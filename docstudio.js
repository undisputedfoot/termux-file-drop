/**
 * Document Studio for Termux Drop:
 *  - Metadata Inspector & 1-Click Privacy Scrubber (EXIF/GPS/PDF/DOCX)
 *  - Visual PDF Page Editor (reorder, delete/extract, rotate, watermark, merge)
 *  - PDF <-> DOCX Converter & Document Composer
 */

(() => {
    function bridge() {
        return window.DropBridge || {};
    }

    async function apiJson(url, opts = {}) {
        const B = bridge();
        const res = await fetch(url, {
            ...opts,
            headers: B.authHeaders ? B.authHeaders(opts.headers || {}) : (opts.headers || {}),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            throw new Error(data.error || `Request failed (${res.status})`);
        }
        return data;
    }

    const SENSITIVE_META_KEYS = /gps|lat|lon|location|author|creator|owner|camera|make|model|software|serial|modified|company|manager|producer/i;

    async function openMetadataModal(item) {
        const B = bridge();
        const esc = B.escapeHtml || ((s) => String(s));
        const view = B.getView ? B.getView() : 'files';
        B.openDialog(
            `🕵️ Metadata Inspector — ${item.name}`,
            `<p class="subtitle">Scanning file headers, EXIF, GPS & document properties...</p>`,
            [{ label: 'Close', onClick: (c) => c() }],
            true
        );

        try {
            const q = new URLSearchParams({ path: item.path, view });
            const data = await apiJson(`/api/doc/meta?${q}`);
            const entries = Object.entries(data.meta || {});
            const sensitiveCount = entries.filter(([k]) => SENSITIVE_META_KEYS.test(k)).length;

            const rowsHtml = entries.length
                ? `<div class="meta-table">
                    ${entries.map(([k, v]) => {
                        const isSens = SENSITIVE_META_KEYS.test(k);
                        return `<div class="meta-row ${isSens ? 'meta-sensitive' : ''}">
                            <div class="meta-key">${isSens ? '⚠️ ' : ''}${esc(k)}</div>
                            <div class="meta-val">${esc(v)}</div>
                        </div>`;
                    }).join('')}
                   </div>`
                : `<p class="subtitle">No hidden metadata tags found.</p>`;

            const summaryBanner = sensitiveCount > 0
                ? `<div class="banner warn-banner">Found <strong>${sensitiveCount}</strong> privacy/device field(s) (e.g., GPS, author, camera, or software). You can scrub them cleanly in one click!</div>`
                : `<div class="banner info-banner">This file looks clean or only contains basic structural info.</div>`;

            B.openDialog(
                `🕵️ Metadata Inspector — ${item.name}`,
                `<div class="stack">
                    ${summaryBanner}
                    ${rowsHtml}
                    <label class="row" style="gap:8px;font-size:0.86rem">
                        <input type="checkbox" id="metaOverwriteChk" />
                        <span>Overwrite original file instead of creating <code>clean_${esc(item.name)}</code></span>
                    </label>
                </div>`,
                [
                    {
                        label: '🧹 Strip All Metadata',
                        className: 'btn btn-primary',
                        onClick: async (close) => {
                            try {
                                const overwrite = Boolean(document.getElementById('metaOverwriteChk')?.checked);
                                const out = await apiJson('/api/doc/strip-meta', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ path: item.path, view, overwrite }),
                                });
                                close();
                                B.celebrate && B.celebrate();
                                B.playTone && B.playTone('success');
                                B.showToast && B.showToast(`Metadata stripped! Saved: ${out.path}`);
                                B.refresh && B.refresh();
                            } catch (err) {
                                B.showToast && B.showToast(err.message);
                            }
                        },
                    },
                    { label: 'Close', onClick: (c) => c() },
                ],
                true
            );
        } catch (err) {
            B.openDialog(
                `🕵️ Metadata Inspector — ${item.name}`,
                `<div class="banner error-banner">${esc(err.message)}</div>`,
                [{ label: 'Close', onClick: (c) => c() }]
            );
        }
    }

    async function openPdfEditorModal(item) {
        const B = bridge();
        const esc = B.escapeHtml || ((s) => String(s));
        const view = B.getView ? B.getView() : 'files';
        B.openDialog(
            `📄 PDF Studio — ${item.name}`,
            `<p class="subtitle">Analyzing PDF pages...</p>`,
            [{ label: 'Cancel', onClick: (c) => c() }],
            true
        );

        try {
            const q = new URLSearchParams({ path: item.path, view });
            const data = await apiJson(`/api/doc/pdf-info?${q}`);
            const pagesState = (data.pages || []).map((p) => ({
                page: p.page,
                keep: true,
                deltaRot: 0,
                origRot: p.rotate || 0,
                preview: p.preview || '',
            }));

            const stem = item.name.toLowerCase().endsWith('.pdf') ? item.name.slice(0, -4) : item.name;
            B.openDialog(
                `📄 PDF Studio — ${item.name} (${pagesState.length} pages)`,
                `<div class="stack">
                    <div class="row wrap" style="gap:6px">
                        <button type="button" class="btn btn-sm" id="pdfSelAllBtn">✅ All</button>
                        <button type="button" class="btn btn-sm" id="pdfSelNoneBtn">☐ None</button>
                        <button type="button" class="btn btn-sm" id="pdfReverseBtn">⇅ Reverse</button>
                        <button type="button" class="btn btn-sm" id="pdfRotAllBtn">🔄 Rotate All +90°</button>
                    </div>
                    <div class="row wrap" style="gap:8px">
                        <input id="pdfWatermarkInp" class="input" placeholder="Optional watermark stamp (e.g. CONFIDENTIAL)" style="flex:1;min-width:190px" />
                        <input id="pdfOutNameInp" class="input" value="${esc(stem)}_edited.pdf" placeholder="Output filename.pdf" style="flex:1;min-width:180px" />
                    </div>
                    <label class="row" style="gap:8px;font-size:0.84rem">
                        <input type="checkbox" id="pdfOverwriteChk" />
                        <span>Overwrite original PDF (creates Time Machine snapshot first)</span>
                    </label>
                    <div id="pdfPageList" class="pdf-page-list"></div>
                </div>`,
                [
                    {
                        label: '💾 Save Edited PDF',
                        className: 'btn btn-primary',
                        onClick: async (close) => {
                            const kept = pagesState.filter((p) => p.keep);
                            if (!kept.length) {
                                B.showToast && B.showToast('Keep at least 1 page');
                                return;
                            }
                            const rotations = {};
                            kept.forEach((p) => {
                                if (p.deltaRot % 360 !== 0) rotations[String(p.page)] = p.deltaRot % 360;
                            });
                            const watermark = (document.getElementById('pdfWatermarkInp')?.value || '').trim();
                            const overwrite = Boolean(document.getElementById('pdfOverwriteChk')?.checked);
                            const outName = overwrite
                                ? item.name
                                : ((document.getElementById('pdfOutNameInp')?.value || '').trim() || `${stem}_edited.pdf`);
                            try {
                                const out = await apiJson('/api/doc/pdf-edit', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({
                                        path: item.path,
                                        view,
                                        keep_pages: kept.map((p) => p.page),
                                        page_rotations: rotations,
                                        watermark,
                                        overwrite,
                                        out_name: outName,
                                    }),
                                });
                                close();
                                B.celebrate && B.celebrate();
                                B.playTone && B.playTone('success');
                                B.showToast && B.showToast(`Saved edited PDF: ${out.path}`);
                                B.refresh && B.refresh();
                            } catch (err) {
                                B.showToast && B.showToast(err.message);
                            }
                        },
                    },
                    { label: 'Cancel', onClick: (c) => c() },
                ],
                true
            );

            const renderPages = () => {
                const listEl = document.getElementById('pdfPageList');
                if (!listEl) return;
                listEl.innerHTML = pagesState.map((p, idx) => {
                    const totalRot = (p.origRot + p.deltaRot) % 360;
                    return `<div class="pdf-page-card ${p.keep ? '' : 'is-excluded'}" data-idx="${idx}">
                        <label class="row" style="gap:8px;min-width:110px">
                            <input type="checkbox" class="pdf-keep-chk" ${p.keep ? 'checked' : ''} />
                            <strong>Page ${p.page}</strong>
                            <span class="badge">${totalRot}°</span>
                        </label>
                        <div class="pdf-page-snippet">${esc(p.preview || '(Graphic / Scanned Page)')}</div>
                        <div class="row" style="gap:4px">
                            <button type="button" class="btn btn-sm pdf-rot-btn" title="Rotate +90°">🔄</button>
                            <button type="button" class="btn btn-sm pdf-up-btn" ${idx === 0 ? 'disabled' : ''} title="Move Up">⬆️</button>
                            <button type="button" class="btn btn-sm pdf-dn-btn" ${idx === pagesState.length - 1 ? 'disabled' : ''} title="Move Down">⬇️</button>
                        </div>
                    </div>`;
                }).join('');

                listEl.querySelectorAll('.pdf-page-card').forEach((card) => {
                    const idx = Number(card.dataset.idx);
                    card.querySelector('.pdf-keep-chk').onchange = (e) => {
                        pagesState[idx].keep = e.target.checked;
                        card.classList.toggle('is-excluded', !e.target.checked);
                    };
                    card.querySelector('.pdf-rot-btn').onclick = () => {
                        pagesState[idx].deltaRot = (pagesState[idx].deltaRot + 90) % 360;
                        renderPages();
                    };
                    card.querySelector('.pdf-up-btn').onclick = () => {
                        if (idx > 0) {
                            [pagesState[idx - 1], pagesState[idx]] = [pagesState[idx], pagesState[idx - 1]];
                            renderPages();
                        }
                    };
                    card.querySelector('.pdf-dn-btn').onclick = () => {
                        if (idx < pagesState.length - 1) {
                            [pagesState[idx + 1], pagesState[idx]] = [pagesState[idx], pagesState[idx + 1]];
                            renderPages();
                        }
                    };
                });
            };

            renderPages();
            document.getElementById('pdfSelAllBtn').onclick = () => { pagesState.forEach((p) => { p.keep = true; }); renderPages(); };
            document.getElementById('pdfSelNoneBtn').onclick = () => { pagesState.forEach((p) => { p.keep = false; }); renderPages(); };
            document.getElementById('pdfReverseBtn').onclick = () => { pagesState.reverse(); renderPages(); };
            document.getElementById('pdfRotAllBtn').onclick = () => { pagesState.forEach((p) => { p.deltaRot = (p.deltaRot + 90) % 360; }); renderPages(); };
        } catch (err) {
            B.openDialog(
                `📄 PDF Studio — ${item.name}`,
                `<div class="banner error-banner">${esc(err.message)}</div>`,
                [{ label: 'Close', onClick: (c) => c() }]
            );
        }
    }

    function openPdfMergeModal(candidateItems = []) {
        const B = bridge();
        const esc = B.escapeHtml || ((s) => String(s));
        const view = B.getView ? B.getView() : 'files';
        const dir = B.getDir ? B.getDir() : '';
        const pdfs = (candidateItems || []).filter((it) => !it.is_dir && it.name.toLowerCase().endsWith('.pdf'));

        if (pdfs.length < 2) {
            B.showToast && B.showToast('Place or select at least 2 PDF files in this folder to merge');
            return;
        }

        const mergeList = pdfs.map((it) => ({ path: it.path, name: it.name, include: true }));
        B.openDialog(
            '🔗 Merge Multiple PDFs',
            `<div class="stack">
                <p class="subtitle">Order the PDFs top-to-bottom and choose output filename.</p>
                <input id="mergeOutInp" class="input" value="merged_document.pdf" placeholder="merged_document.pdf" />
                <div id="mergeListWrap" class="pdf-page-list"></div>
            </div>`,
            [
                {
                    label: '🔗 Merge Now',
                    className: 'btn btn-primary',
                    onClick: async (close) => {
                        const chosen = mergeList.filter((x) => x.include).map((x) => x.path);
                        if (chosen.length < 2) {
                            B.showToast && B.showToast('Include at least 2 PDFs');
                            return;
                        }
                        const outName = (document.getElementById('mergeOutInp')?.value || '').trim() || 'merged_document.pdf';
                        try {
                            const out = await apiJson('/api/doc/pdf-merge', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ paths: chosen, view, dir, out_name: outName }),
                            });
                            close();
                            B.celebrate && B.celebrate();
                            B.playTone && B.playTone('success');
                            B.showToast && B.showToast(`Merged PDF saved: ${out.path}`);
                            B.refresh && B.refresh();
                        } catch (err) {
                            B.showToast && B.showToast(err.message);
                        }
                    },
                },
                { label: 'Cancel', onClick: (c) => c() },
            ],
            true
        );

        const renderMerge = () => {
            const el = document.getElementById('mergeListWrap');
            if (!el) return;
            el.innerHTML = mergeList.map((m, i) => `
                <div class="pdf-page-card ${m.include ? '' : 'is-excluded'}" data-i="${i}">
                    <label class="row" style="gap:8px;flex:1">
                        <input type="checkbox" class="mg-chk" ${m.include ? 'checked' : ''} />
                        <span>📕 ${esc(m.name)}</span>
                    </label>
                    <div class="row" style="gap:4px">
                        <button type="button" class="btn btn-sm mg-up" ${i === 0 ? 'disabled' : ''}>⬆️</button>
                        <button type="button" class="btn btn-sm mg-dn" ${i === mergeList.length - 1 ? 'disabled' : ''}>⬇️</button>
                    </div>
                </div>
            `).join('');
            el.querySelectorAll('.pdf-page-card').forEach((card) => {
                const i = Number(card.dataset.i);
                card.querySelector('.mg-chk').onchange = (e) => {
                    mergeList[i].include = e.target.checked;
                    card.classList.toggle('is-excluded', !e.target.checked);
                };
                card.querySelector('.mg-up').onclick = () => {
                    if (i > 0) { [mergeList[i - 1], mergeList[i]] = [mergeList[i], mergeList[i - 1]]; renderMerge(); }
                };
                card.querySelector('.mg-dn').onclick = () => {
                    if (i < mergeList.length - 1) { [mergeList[i + 1], mergeList[i]] = [mergeList[i], mergeList[i + 1]]; renderMerge(); }
                };
            });
        };
        renderMerge();
    }

    function openConverterModal(item = null) {
        const B = bridge();
        const esc = B.escapeHtml || ((s) => String(s));
        const view = B.getView ? B.getView() : 'files';
        const dir = B.getDir ? B.getDir() : '';
        const lower = item ? item.name.toLowerCase() : '';
        const isPdf = lower.endsWith('.pdf');
        const isDocx = lower.endsWith('.docx');

        const stem = item ? item.name.replace(/\.[^.]+$/, '') : 'my-document';
        const fileSection = item && (isPdf || isDocx)
            ? `<div class="banner info-banner stack" style="gap:8px">
                <div><strong>Selected File:</strong> ${esc(item.name)}</div>
                <div class="row wrap" style="gap:8px">
                    <input id="convOutInp" class="input" value="${esc(stem)}.${isPdf ? 'docx' : 'pdf'}" style="flex:1;min-width:180px" />
                    <button type="button" class="btn btn-primary" id="convFileRunBtn">
                        ${isPdf ? '📝 Convert PDF → Word (.docx)' : '📕 Convert Word (.docx) → PDF'}
                    </button>
                    ${isDocx ? '<button type="button" class="btn" id="convReadDocxBtn">👀 Read Text</button>' : ''}
                </div>
               </div>`
            : '';

        B.openDialog(
            '🔄 PDF ↔ Word Converter & Doc Studio',
            `<div class="stack">
                ${fileSection}
                <div class="section-divider"><span>Or Create New PDF / Word (.docx)</span></div>
                <input id="compTitleInp" class="input" placeholder="Document Title (optional)" />
                <textarea id="compTextArea" class="textarea" rows="8" placeholder="Write or paste document text here...&#10;&#10;Tip: Start lines with # or ## for headings!"></textarea>
                <div class="row wrap" style="gap:8px">
                    <select id="compFmtSel" class="input" style="max-width:170px">
                        <option value="text_to_pdf">Save as PDF (.pdf)</option>
                        <option value="text_to_docx">Save as Word (.docx)</option>
                    </select>
                    <input id="compFileInp" class="input" placeholder="Filename (auto if empty)" style="flex:1" />
                </div>
            </div>`,
            [
                {
                    label: '✨ Create PDF / Word File',
                    className: 'btn btn-primary',
                    onClick: async (close) => {
                        const mode = document.getElementById('compFmtSel')?.value || 'text_to_pdf';
                        const title = (document.getElementById('compTitleInp')?.value || '').trim();
                        const text = document.getElementById('compTextArea')?.value || '';
                        const outName = (document.getElementById('compFileInp')?.value || '').trim();
                        if (!text.trim() && !title) {
                            B.showToast && B.showToast('Write some content first');
                            return;
                        }
                        try {
                            const out = await apiJson('/api/doc/convert', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ mode, title, text, out_name: outName, dir, view }),
                            });
                            close();
                            B.celebrate && B.celebrate();
                            B.playTone && B.playTone('success');
                            B.showToast && B.showToast(`Created: ${out.path}`);
                            B.refresh && B.refresh();
                        } catch (err) {
                            B.showToast && B.showToast(err.message);
                        }
                    },
                },
                { label: 'Close', onClick: (c) => c() },
            ],
            true
        );

        const runBtn = document.getElementById('convFileRunBtn');
        if (runBtn && item) {
            runBtn.onclick = async () => {
                const mode = isPdf ? 'pdf_to_docx' : 'docx_to_pdf';
                const outName = (document.getElementById('convOutInp')?.value || '').trim();
                runBtn.disabled = true;
                runBtn.textContent = 'Converting...';
                try {
                    const out = await apiJson('/api/doc/convert', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ mode, path: item.path, view, out_name: outName, title: stem }),
                    });
                    B.closeDialog && B.closeDialog();
                    B.celebrate && B.celebrate();
                    B.playTone && B.playTone('success');
                    B.showToast && B.showToast(`Converted! Saved: ${out.path}`);
                    B.refresh && B.refresh();
                } catch (err) {
                    runBtn.disabled = false;
                    runBtn.textContent = isPdf ? '📝 Convert PDF → Word (.docx)' : '📕 Convert Word (.docx) → PDF';
                    B.showToast && B.showToast(err.message);
                }
            };
        }

        const readBtn = document.getElementById('convReadDocxBtn');
        if (readBtn && item) {
            readBtn.onclick = async () => {
                try {
                    const out = await apiJson('/api/doc/convert', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ mode: 'docx_to_text', path: item.path, view }),
                    });
                    document.getElementById('compTitleInp').value = stem;
                    document.getElementById('compTextArea').value = out.text || '';
                    B.showToast && B.showToast('Loaded Word text into composer!');
                } catch (err) {
                    B.showToast && B.showToast(err.message);
                }
            };
        }
    }

    window.DropDocStudio = {
        openMetadataModal,
        openPdfEditorModal,
        openPdfMergeModal,
        openConverterModal,
    };
})();
