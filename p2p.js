/**
 * Direct P2P WebRTC Transfer, Voice Note Recorder, Audio Playlist & Photo Slideshow
 */

window.P2PTransfer = (() => {
    const ICE_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
    let activePc = null;
    let pollTimer = null;

    function stop() {
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        if (activePc) { try { activePc.close(); } catch {} activePc = null; }
    }

    async function postSignal(code, target, msg) {
        await fetch('/api/p2p/signal', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code, target, msg }),
        });
    }

    function startPolling(code, myRole, onMsg) {
        let since = 0;
        pollTimer = setInterval(async () => {
            try {
                const res = await fetch(`/api/p2p/poll?code=${encodeURIComponent(code)}&role=${myRole}&since=${since}`);
                if (!res.ok) return;
                const data = await res.json();
                since = data.next || since;
                for (const m of (data.messages || [])) await onMsg(m);
            } catch {}
        }, 1200);
    }

    async function sendFile(file, onStatus, onProgress) {
        stop();
        const res = await fetch('/api/p2p/create', { method: 'POST' });
        const { code } = await res.json();
        onStatus(`Room Code: ${code} — Waiting for receiver...`, code);

        const pc = new RTCPeerConnection(ICE_CONFIG);
        activePc = pc;
        const dc = pc.createDataChannel('file-beam', { ordered: true });
        dc.bufferedAmountLowThreshold = 262144;

        pc.onicecandidate = (e) => {
            if (e.candidate) postSignal(code, 'receiver', { type: 'ice', candidate: e.candidate });
        };

        dc.onopen = async () => {
            onStatus('Connected! Beaming directly...', code);
            dc.send(JSON.stringify({ name: file.name, size: file.size, type: file.type || 'application/octet-stream' }));
            const CHUNK = 16384;
            let offset = 0;
            while (offset < file.size) {
                if (dc.bufferedAmount > 1048576) {
                    await new Promise((r) => { dc.onbufferedamountlow = r; setTimeout(r, 50); });
                }
                const slice = await file.slice(offset, offset + CHUNK).arrayBuffer();
                dc.send(slice);
                offset += slice.byteLength;
                onProgress(Math.round((offset / file.size) * 100));
            }
            dc.send(JSON.stringify({ done: true }));
            onStatus(`Sent "${file.name}" directly!`, code);
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await postSignal(code, 'receiver', { type: 'offer', sdp: offer });

        startPolling(code, 'sender', async (msg) => {
            if (msg.type === 'answer') await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
            else if (msg.type === 'ice') await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
        });
        return code;
    }

    async function receiveFile(code, onStatus, onProgress, onDone) {
        stop();
        code = code.trim().toUpperCase();
        onStatus(`Joining room ${code}...`);
        const pc = new RTCPeerConnection(ICE_CONFIG);
        activePc = pc;

        pc.onicecandidate = (e) => {
            if (e.candidate) postSignal(code, 'sender', { type: 'ice', candidate: e.candidate });
        };

        pc.ondatachannel = (ev) => {
            const dc = ev.channel;
            let meta = null;
            const chunks = [];
            let received = 0;
            dc.onmessage = (m) => {
                if (typeof m.data === 'string') {
                    const info = JSON.parse(m.data);
                    if (info.done && meta) {
                        const blob = new Blob(chunks, { type: meta.type });
                        onStatus(`Received "${meta.name}"!`);
                        onDone(blob, meta.name);
                        stop();
                    } else if (info.name) {
                        meta = info;
                        onStatus(`Receiving "${meta.name}"...`);
                    }
                } else if (meta) {
                    chunks.push(m.data);
                    received += m.data.byteLength;
                    onProgress(Math.min(100, Math.round((received / Math.max(1, meta.size)) * 100)));
                }
            };
        };

        startPolling(code, 'receiver', async (msg) => {
            if (msg.type === 'offer') {
                await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
                const answer = await pc.createAnswer();
                await pc.setLocalDescription(answer);
                await postSignal(code, 'sender', { type: 'answer', sdp: answer });
                onStatus('Handshaking peer-to-peer...');
            } else if (msg.type === 'ice') {
                await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
            }
        });
    }

    return { sendFile, receiveFile, stop };
})();
