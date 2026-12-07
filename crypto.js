/**
 * Client-side utilities for Termux Drop:
 *  - Zero-knowledge WebCrypto AES-256-GCM encryption/decryption (TDENC1)
 *  - Image compression via <canvas>
 *  - Multi-image Scan-to-PDF generator (PDF 1.4 /DCTDecode)
 *  - Safe Markdown-to-HTML renderer
 */

const TDENC_MAGIC = new TextEncoder().encode('TDENC1'); // 6 bytes

async function deriveAesKey(passphrase, salt, usage) {
    const baseKey = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(passphrase),
        'PBKDF2',
        false,
        ['deriveKey']
    );
    return crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
        baseKey,
        { name: 'AES-GCM', length: 256 },
        false,
        [usage]
    );
}

window.encryptFileWithPassphrase = async function encryptFileWithPassphrase(fileOrBlob, passphrase) {
    if (!window.crypto || !window.crypto.subtle) {
        throw new Error('WebCrypto requires HTTPS or localhost');
    }
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveAesKey(passphrase, salt, 'encrypt');
    const plainBuf = await fileOrBlob.arrayBuffer();
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plainBuf);
    const cipherBytes = new Uint8Array(cipherBuf);

    const out = new Uint8Array(TDENC_MAGIC.length + salt.length + iv.length + cipherBytes.length);
    out.set(TDENC_MAGIC, 0);
    out.set(salt, TDENC_MAGIC.length);
    out.set(iv, TDENC_MAGIC.length + salt.length);
    out.set(cipherBytes, TDENC_MAGIC.length + salt.length + iv.length);
    return new Blob([out], { type: 'application/octet-stream' });
};

window.decryptBytesWithPassphrase = async function decryptBytesWithPassphrase(arrayBuffer, passphrase) {
    if (!window.crypto || !window.crypto.subtle) {
        throw new Error('WebCrypto requires HTTPS or localhost');
    }
    const bytes = new Uint8Array(arrayBuffer);
    if (bytes.length < 35) throw new Error('Invalid encrypted file');
    for (let i = 0; i < TDENC_MAGIC.length; i++) {
        if (bytes[i] !== TDENC_MAGIC[i]) throw new Error('Not a TDENC1 encrypted file');
    }
    const salt = bytes.slice(6, 22);
    const iv = bytes.slice(22, 34);
    const cipher = bytes.slice(34);
    const key = await deriveAesKey(passphrase, salt, 'decrypt');
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
    return new Uint8Array(plainBuf);
};

window.compressImageFile = function compressImageFile(file, maxDim = 1920, quality = 0.82) {
    return new Promise((resolve) => {
        if (!file.type || !file.type.startsWith('image/') || file.type === 'image/svg+xml' || file.type === 'image/gif') {
            return resolve(file);
        }
        const img = new Image();
        const url = URL.createObjectURL(file);
        img.onload = () => {
            URL.revokeObjectURL(url);
            let { width, height } = img;
            if (width > maxDim || height > maxDim) {
                const ratio = Math.min(maxDim / width, maxDim / height);
                width = Math.round(width * ratio);
                height = Math.round(height * ratio);
            }
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, width, height);
            canvas.toBlob((blob) => {
                if (!blob || blob.size >= file.size) return resolve(file);
                const newName = file.name.replace(/\.[^.]+$/, '') + '.jpg';
                resolve(new File([blob], newName, { type: 'image/jpeg' }));
            }, 'image/jpeg', quality);
        };
        img.onerror = () => {
            URL.revokeObjectURL(url);
            resolve(file);
        };
        img.src = url;
    });
};

window.imagesToPdfBlob = async function imagesToPdfBlob(imageFiles) {
    const pages = [];
    for (const file of imageFiles) {
        const jpgData = await new Promise((resolve, reject) => {
            const img = new Image();
            const url = URL.createObjectURL(file);
            img.onload = () => {
                URL.revokeObjectURL(url);
                let w = img.width;
                let h = img.height;
                const maxDim = 1800;
                if (w > maxDim || h > maxDim) {
                    const r = Math.min(maxDim / w, maxDim / h);
                    w = Math.round(w * r);
                    h = Math.round(h * r);
                }
                const canvas = document.createElement('canvas');
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, w, h);
                ctx.drawImage(img, 0, 0, w, h);
                canvas.toBlob(async (blob) => {
                    const buf = await blob.arrayBuffer();
                    resolve({ width: w, height: h, bytes: new Uint8Array(buf) });
                }, 'image/jpeg', 0.85);
            };
            img.onerror = () => {
                URL.revokeObjectURL(url);
                reject(new Error('Invalid image: ' + file.name));
            };
            img.src = url;
        });
        pages.push(jpgData);
    }

    // Build minimal valid PDF 1.4
    const enc = new TextEncoder();
    const parts = [enc.encode('%PDF-1.4\n')];
    const offsets = [0];
    let byteLen = parts[0].length;

    const pushChunk = (chunk) => {
        parts.push(chunk);
        byteLen += chunk.length;
    };

    const addObj = (id, bodyBytes) => {
        offsets[id] = byteLen;
        pushChunk(enc.encode(`${id} 0 obj\n`));
        pushChunk(bodyBytes);
        pushChunk(enc.encode('\nendobj\n'));
    };

    // Object IDs: 1 = Catalog, 2 = Pages, then per page (3 + i*3 = Page, 4 + i*3 = Contents, 5 + i*3 = Image XObject)
    const pageIds = pages.map((_, i) => 3 + i * 3);
    addObj(1, enc.encode('<< /Type /Catalog /Pages 2 0 R >>'));
    addObj(2, enc.encode(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`));

    pages.forEach((pg, i) => {
        const pageId = 3 + i * 3;
        const contentId = 4 + i * 3;
        const imgId = 5 + i * 3;
        const pageW = 595; // A4 width in pt
        const pageH = Math.round((pg.height / pg.width) * pageW);
        const contentStr = `q\n${pageW} 0 0 ${pageH} 0 0 cm\n/Im0 Do\nQ\n`;

        addObj(pageId, enc.encode(
            `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>`
        ));
        addObj(contentId, enc.encode(
            `<< /Length ${contentStr.length} >>\nstream\n${contentStr}endstream`
        ));

        const imgHeader = enc.encode(
            `<< /Type /XObject /Subtype /Image /Width ${pg.width} /Height ${pg.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${pg.bytes.length} >>\nstream\n`
        );
        const imgFooter = enc.encode('\nendstream');
        const combined = new Uint8Array(imgHeader.length + pg.bytes.length + imgFooter.length);
        combined.set(imgHeader, 0);
        combined.set(pg.bytes, imgHeader.length);
        combined.set(imgFooter, imgHeader.length + pg.bytes.length);
        addObj(imgId, combined);
    });

    const xrefStart = byteLen;
    let xref = `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
    for (let i = 1; i < offsets.length; i++) {
        xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
    }
    xref += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
    pushChunk(enc.encode(xref));

    return new Blob(parts, { type: 'application/pdf' });
};

window.renderMarkdownSafe = function renderMarkdownSafe(md) {
    const esc = (s) => String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const codeBlocks = [];
    let src = esc(md).replace(/```[\w-]*\n([\s\S]*?)```/g, (_, code) => {
        const idx = codeBlocks.length;
        codeBlocks.push(`<pre class="md-pre"><code>${code}</code></pre>`);
        return `\x00CB${idx}\x00`;
    });

    const lines = src.split('\n');
    const out = [];
    let inList = false;
    const inline = (t) => t
        .replace(/`([^`]+)`/g, '<code class="md-code">$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\*([^*]+)\*/g, '<em>$1</em>')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');

    for (const raw of lines) {
        const line = raw.trimEnd();
        if (/^\x00CB\d+\x00$/.test(line.trim())) {
            if (inList) { out.push('</ul>'); inList = false; }
            out.push(line.trim());
            continue;
        }
        if (/^#{1,3}\s+/.test(line)) {
            if (inList) { out.push('</ul>'); inList = false; }
            const lvl = line.match(/^(#{1,3})/)[1].length;
            out.push(`<h${lvl} class="md-h">${inline(line.slice(lvl + 1))}</h${lvl}>`);
        } else if (/^[-*]\s+/.test(line)) {
            if (!inList) { out.push('<ul class="md-ul">'); inList = true; }
            out.push(`<li>${inline(line.slice(2))}</li>`);
        } else if (/^&gt;\s?/.test(line)) {
            if (inList) { out.push('</ul>'); inList = false; }
            out.push(`<blockquote class="md-quote">${inline(line.replace(/^&gt;\s?/, ''))}</blockquote>`);
        } else if (/^---+$/.test(line.trim())) {
            if (inList) { out.push('</ul>'); inList = false; }
            out.push('<hr class="md-hr">');
        } else if (!line.trim()) {
            if (inList) { out.push('</ul>'); inList = false; }
        } else {
            if (inList) { out.push('</ul>'); inList = false; }
            out.push(`<p class="md-p">${inline(line)}</p>`);
        }
    }
    if (inList) out.push('</ul>');
    let html = out.join('\n');
    codeBlocks.forEach((blk, idx) => {
        html = html.replace(`\x00CB${idx}\x00`, blk);
    });
    return html;
};
