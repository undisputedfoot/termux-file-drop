/**
 * Lightweight zero-dependency QR Code SVG & Poster PNG generator (Byte mode, ECC Level L, Versions 1-10).
 */
window.makeQrMatrix = function makeQrMatrix(text) {
    const utf8 = new TextEncoder().encode(text);

    // [version, totalCodewords, dataCodewords, ecPerBlock, blocksGroup1, dataPerG1, blocksGroup2, dataPerG2]
    const VERSIONS = [
        [1, 26, 19, 7, 1, 19, 0, 0],
        [2, 44, 34, 10, 1, 34, 0, 0],
        [3, 70, 55, 15, 1, 55, 0, 0],
        [4, 100, 80, 20, 1, 80, 0, 0],
        [5, 134, 108, 26, 1, 108, 0, 0],
        [6, 172, 136, 18, 2, 68, 0, 0],
        [7, 196, 156, 20, 2, 78, 0, 0],
        [8, 242, 194, 24, 2, 97, 0, 0],
        [9, 292, 232, 30, 2, 116, 0, 0],
        [10, 346, 274, 18, 2, 68, 2, 69],
    ];

    const ALIGN_POS = [
        [],
        [6, 18],
        [6, 22],
        [6, 26],
        [6, 30],
        [6, 34],
        [6, 22, 38],
        [6, 24, 42],
        [6, 26, 46],
        [6, 28, 50],
    ];

    let spec = null;
    for (const v of VERSIONS) {
        const countBits = v[0] <= 9 ? 8 : 16;
        const capBytes = Math.floor((v[2] * 8 - 4 - countBits) / 8);
        if (utf8.length <= capBytes) {
            spec = v;
            break;
        }
    }
    if (!spec) {
        return null;
    }

    const [ver, , dataCodewords, ecPerBlock, b1, d1, b2, d2] = spec;
    const size = ver * 4 + 17;

    // Bit buffer
    const bits = [];
    const pushBits = (val, len) => {
        for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    pushBits(0b0100, 4); // Byte mode
    pushBits(utf8.length, ver <= 9 ? 8 : 16);
    for (const byte of utf8) pushBits(byte, 8);
    const maxDataBits = dataCodewords * 8;
    pushBits(0, Math.min(4, maxDataBits - bits.length));
    while (bits.length % 8 !== 0) bits.push(0);
    const padBytes = [0xec, 0x11];
    for (let i = 0; bits.length < maxDataBits; i++) pushBits(padBytes[i % 2], 8);

    const dataBytes = new Uint8Array(dataCodewords);
    for (let i = 0; i < dataCodewords; i++) {
        let b = 0;
        for (let k = 0; k < 8; k++) b = (b << 1) | bits[i * 8 + k];
        dataBytes[i] = b;
    }

    // GF(256) arithmetic (primitive poly 0x11d)
    const gfMul = (x, y) => {
        let r = 0;
        for (let i = 7; i >= 0; i--) {
            r = (r << 1) ^ ((r >>> 7) * 0x11d);
            if ((y >>> i) & 1) r ^= x;
        }
        return r;
    };

    const rsGenerator = (degree) => {
        let poly = new Uint8Array([1]);
        let root = 1;
        for (let i = 0; i < degree; i++) {
            const next = new Uint8Array(poly.length + 1);
            for (let j = 0; j < poly.length; j++) {
                next[j] ^= poly[j];
                next[j + 1] ^= gfMul(poly[j], root);
            }
            poly = next;
            root = gfMul(root, 2);
        }
        return poly;
    };

    const rsRemainder = (data, gen) => {
        const deg = gen.length - 1;
        const rem = new Uint8Array(deg);
        for (const b of data) {
            const factor = b ^ rem[0];
            rem.copyWithin(0, 1);
            rem[deg - 1] = 0;
            for (let j = 0; j < deg; j++) rem[j] ^= gfMul(gen[j + 1], factor);
        }
        return rem;
    };

    const gen = rsGenerator(ecPerBlock);
    const blocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (let i = 0; i < b1 + b2; i++) {
        const len = i < b1 ? d1 : d2;
        const slice = dataBytes.slice(offset, offset + len);
        offset += len;
        blocks.push(slice);
        ecBlocks.push(rsRemainder(slice, gen));
    }

    const interleaved = [];
    const maxBlockLen = Math.max(d1, d2 || 0);
    for (let i = 0; i < maxBlockLen; i++) {
        for (const blk of blocks) if (i < blk.length) interleaved.push(blk[i]);
    }
    for (let i = 0; i < ecPerBlock; i++) {
        for (const ec of ecBlocks) interleaved.push(ec[i]);
    }

    const codeBits = [];
    for (const byte of interleaved) {
        for (let i = 7; i >= 0; i--) codeBits.push((byte >>> i) & 1);
    }

    // Matrix setup: modules (-1 = unset, 0 = light, 1 = dark), isFunc boolean
    const grid = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

    const setFunc = (r, c, val) => {
        if (r >= 0 && r < size && c >= 0 && c < size) {
            grid[r][c] = val ? 1 : 0;
            isFunc[r][c] = 1;
        }
    };

    const drawFinder = (r0, c0) => {
        for (let dr = -1; dr <= 7; dr++) {
            for (let dc = -1; dc <= 7; dc++) {
                const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
                const dark = dist !== 2 && dist !== 4;
                setFunc(r0 + dr, c0 + dc, dark);
            }
        }
    };

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
        setFunc(6, i, i % 2 === 0);
        setFunc(i, 6, i % 2 === 0);
    }

    // Alignment patterns
    const pos = ALIGN_POS[ver - 1];
    for (const r of pos) {
        for (const c of pos) {
            if (isFunc[r][c]) continue;
            for (let dr = -2; dr <= 2; dr++) {
                for (let dc = -2; dc <= 2; dc++) {
                    setFunc(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
                }
            }
        }
    }

    // Reserve format areas + dark module
    for (let i = 0; i < 9; i++) {
        if (i !== 6) {
            setFunc(8, i, 0);
            setFunc(i, 8, 0);
        }
    }
    for (let i = 0; i < 8; i++) {
        setFunc(8, size - 1 - i, 0);
        setFunc(size - 1 - i, 8, 0);
    }
    setFunc(size - 8, 8, 1);

    // Version info for ver >= 7
    if (ver >= 7) {
        let rem = ver;
        for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
        const vbits = (ver << 12) | rem;
        for (let i = 0; i < 18; i++) {
            const bit = (vbits >>> i) & 1;
            const a = size - 11 + (i % 3);
            const b = Math.floor(i / 3);
            setFunc(a, b, bit);
            setFunc(b, a, bit);
        }
    }

    // Place data bits in zig-zag
    let bitIdx = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        for (let vert = 0; vert < size; vert++) {
            for (let j = 0; j < 2; j++) {
                const c = right - j;
                const upward = ((right + 1) & 2) === 0;
                const r = upward ? size - 1 - vert : vert;
                if (!isFunc[r][c]) {
                    grid[r][c] = bitIdx < codeBits.length ? codeBits[bitIdx++] : 0;
                }
            }
        }
    }

    // Mask evaluation & selection
    const maskCond = (m, r, c) => {
        switch (m) {
            case 0: return (r + c) % 2 === 0;
            case 1: return r % 2 === 0;
            case 2: return c % 3 === 0;
            case 3: return (r + c) % 3 === 0;
            case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
            case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
            case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
            default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
        }
    };

    const drawFormat = (mat, mask) => {
        const data = (0b01 << 3) | mask; // ECC Level L = 01
        let rem = data;
        for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
        const fbits = ((data << 10) | rem) ^ 0x5412;
        for (let i = 0; i <= 5; i++) mat[8][i] = (fbits >>> i) & 1;
        mat[8][7] = (fbits >>> 6) & 1;
        mat[8][8] = (fbits >>> 7) & 1;
        mat[7][8] = (fbits >>> 8) & 1;
        for (let i = 9; i < 15; i++) mat[14 - i][8] = (fbits >>> i) & 1;
        for (let i = 0; i < 8; i++) mat[size - 1 - i][8] = (fbits >>> i) & 1;
        for (let i = 8; i < 15; i++) mat[8][size - 15 + i] = (fbits >>> i) & 1;
    };

    const penalty = (mat) => {
        let p = 0;
        // Run lengths + 2x2 blocks
        for (let r = 0; r < size; r++) {
            let run = 1;
            for (let c = 1; c < size; c++) {
                if (mat[r][c] === mat[r][c - 1]) run++;
                else { if (run >= 5) p += 3 + (run - 5); run = 1; }
                if (r > 0 && mat[r][c] === mat[r - 1][c] && mat[r][c] === mat[r][c - 1] && mat[r][c] === mat[r - 1][c - 1]) {
                    p += 3;
                }
            }
            if (run >= 5) p += 3 + (run - 5);
        }
        for (let c = 0; c < size; c++) {
            let run = 1;
            for (let r = 1; r < size; r++) {
                if (mat[r][c] === mat[r - 1][c]) run++;
                else { if (run >= 5) p += 3 + (run - 5); run = 1; }
            }
            if (run >= 5) p += 3 + (run - 5);
        }
        return p;
    };

    let bestMat = null;
    let bestScore = Infinity;
    for (let m = 0; m < 8; m++) {
        const cand = grid.map((row, r) => row.map((v, c) => (isFunc[r][c] ? v : v ^ (maskCond(m, r, c) ? 1 : 0))));
        drawFormat(cand, m);
        const s = penalty(cand);
        if (s < bestScore) {
            bestScore = s;
            bestMat = cand;
        }
    }

    return bestMat;
};

window.makeQrSvg = function makeQrSvg(text, sizePx = 180) {
    const mat = window.makeQrMatrix(text);
    if (!mat) {
        return `<div style="padding:12px;font-size:12px;color:var(--dim)">URL too long for QR</div>`;
    }
    const size = mat.length;
    const quiet = 2;
    const total = size + quiet * 2;
    let pathD = '';
    for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
            if (mat[r][c]) {
                pathD += `M${c + quiet},${r + quiet}h1v1h-1z`;
            }
        }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${sizePx}" height="${sizePx}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" style="background:#ffffff;border-radius:10px;display:block;margin:0 auto"><path d="${pathD}" fill="#000000"/></svg>`;
};

window.makeQrPosterDataUrl = function makeQrPosterDataUrl(url, title = 'Termux Drop', subtitle = 'Scan with phone camera') {
    const mat = window.makeQrMatrix(url);
    if (!mat) return null;
    const canvas = document.createElement('canvas');
    canvas.width = 520;
    canvas.height = 660;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#0b1120';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.fillStyle = '#1e293b';
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.roundRect(24, 24, 472, 612, 24);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#38bdf8';
    ctx.font = 'bold 26px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('⚡ Termux Drop', 260, 74);

    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 22px sans-serif';
    const safeTitle = title.length > 32 ? title.slice(0, 29) + '...' : title;
    ctx.fillText(safeTitle, 260, 114);

    // White QR background
    const qrBox = 340;
    const qrX = (canvas.width - qrBox) / 2;
    const qrY = 148;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.roundRect(qrX, qrY, qrBox, qrBox, 16);
    ctx.fill();

    const size = mat.length;
    const quiet = 2;
    const cell = Math.floor((qrBox - 24) / (size + quiet * 2));
    const drawSize = cell * (size + quiet * 2);
    const startX = qrX + (qrBox - drawSize) / 2;
    const startY = qrY + (qrBox - drawSize) / 2;
    ctx.fillStyle = '#000000';
    for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
            if (mat[r][c]) {
                ctx.fillRect(startX + (c + quiet) * cell, startY + (r + quiet) * cell, cell, cell);
            }
        }
    }

    ctx.fillStyle = '#94a3b8';
    ctx.font = '16px sans-serif';
    ctx.fillText(subtitle.slice(0, 46), 260, 530);

    ctx.fillStyle = '#38bdf8';
    ctx.font = '14px monospace';
    const shortUrl = url.length > 48 ? url.slice(0, 45) + '...' : url;
    ctx.fillText(shortUrl, 260, 575);

    return canvas.toDataURL('image/png');
};
