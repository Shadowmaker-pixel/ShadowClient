// Macht aus Bildern Cape-Texturen (64×32 Einheiten). Gleiche Datei im Launcher und auf der Verwaltungsseite.
// Schilde (convert(datei, true), nur im Launcher) haben dasselbe Format: Minecraft benutzt von der 64×64-Textur nur die obere Hälfte.
// Animierte Capes: GIF, animiertes WEBP/PNG oder eine fertige Vorlage mit mehreren Cape-Texturen untereinander.
window.CapeTools = (() => {
    const MAX_BYTES = 5 * 1024 * 1024, MAX_FRAMES = 64, MIN_MS = 50;
    const canvas = (w, h) => { const c = document.createElement("canvas"); c.width = w; c.height = h; return c; };
    const pen = (c) => c.getContext("2d", { willReadFrequently: true });
    const toBlob = (c) => new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(new Error("Das ist kein gültiges Bild.")), "image/png"));
    const empty = (x, sx, sy, w, h) => { const d = x.getImageData(sx, sy, w, h).data; for (let i = 3; i < d.length; i += 4) if (d[i] > 8) return false; return true; };
    // Fertige Cape-Vorlage? Dann ist die Rückseite gefüllt und die unbenutzte Ecke leer.
    const isTemplate = (x, u, y = 0) => !empty(x, u, y + u, 10 * u, 16 * u) && (u === 1 || empty(x, 0, y, u, u));

    // Minecraft nimmt mit Cape auch dessen Elytra-Fläche. Ist sie leer, wären die Flügel unsichtbar.
    function paintElytra(x, u, src, sx, sy, sw, sh) {
        const pic = canvas(sw, sh); pen(pic).drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh);
        x.imageSmoothingEnabled = false;
        for (const [dx, dy, dw, dh] of [[24, 0, 10, 2], [34, 0, 10, 2], [22, 2, 2, 20], [34, 2, 2, 20], [24, 2, 10, 20], [36, 2, 10, 20]]) x.drawImage(pic, dx * u, dy * u, dw * u, dh * u);
    }

    // Vorlagen bleiben, wie sie sind; jedes andere Bild wird mittig auf die Rückseite (10×16) gelegt.
    function texture(img, maxUnit) {
        const w = img.width, h = img.height;
        let unit = 0;
        if (w === h * 2 && w % 64 === 0) unit = w / 64;
        else if (w % 22 === 0 && h * 22 === w * 17) unit = w / 22;
        else if (w % 46 === 0 && h * 46 === w * 22) unit = w / 46;
        if (unit && unit <= 32) {
            const c = canvas(64 * unit, 32 * unit), x = pen(c);
            x.drawImage(img, 0, 0);
            if (isTemplate(x, unit)) {
                if (empty(x, 22 * unit, 0, 24 * unit, 22 * unit)) paintElytra(x, unit, c, unit, unit, 10 * unit, 16 * unit);
                return unit > maxUnit ? scaled(c, 64 * maxUnit, 32 * maxUnit) : c;
            }
        }
        const cw = Math.min(w, h * 10 / 16), ch = cw * 16 / 10;
        const u = [1, 2, 4, 8, 16].find(k => k === maxUnit || 10 * k >= cw) || maxUnit;
        const back = canvas(10 * u, 16 * u), bx = pen(back);
        bx.fillStyle = "#15151d"; bx.fillRect(0, 0, back.width, back.height);
        bx.imageSmoothingEnabled = cw > 32; bx.imageSmoothingQuality = "high";
        bx.drawImage(img, (w - cw) / 2, (h - ch) / 2, cw, ch, 0, 0, back.width, back.height);
        const c = canvas(64 * u, 32 * u), x = pen(c), bw = back.width, bh = back.height;
        x.imageSmoothingEnabled = false;
        x.drawImage(back, u, u);                                                  // außen
        x.drawImage(back, 12 * u, u); x.fillStyle = "rgba(0,0,0,.35)"; x.fillRect(12 * u, u, bw, bh); // innen, dunkler
        x.drawImage(back, 0, 0, bw, 1, u, 0, bw, u);                              // Kanten
        x.drawImage(back, 0, bh - 1, bw, 1, 11 * u, 0, bw, u);
        x.drawImage(back, 0, 0, 1, bh, 0, u, u, bh);
        x.drawImage(back, bw - 1, 0, 1, bh, 11 * u, u, u, bh);
        paintElytra(x, u, back, 0, 0, bw, bh);
        return c;
    }
    // Schild: Das Bild kommt auf Vorder- und Rückseite (12×22), denn aus den eigenen Augen sieht man nur die Rückseite.
    // Fertige Schild-Vorlagen (64×64) bleiben, wie sie sind.
    function shieldTexture(img, maxUnit) {
        const w = img.width, h = img.height, unit = w / 64;
        if (w === h && Number.isInteger(unit) && unit <= 32) {
            const c = canvas(w, h), x = pen(c);
            x.drawImage(img, 0, 0);
            if (!empty(x, unit, unit, 12 * unit, 22 * unit) && empty(x, 0, 32 * unit, w, 32 * unit)) {
                const top = canvas(w, h / 2); pen(top).drawImage(c, 0, 0);
                return unit > maxUnit ? scaled(top, 64 * maxUnit, 32 * maxUnit) : top;
            }
        }
        const cw = Math.min(w, h * 12 / 22), ch = cw * 22 / 12;
        const u = [1, 2, 4, 8, 16].find(k => k === maxUnit || 12 * k >= cw) || maxUnit;
        const face = canvas(12 * u, 22 * u), fx = pen(face), bw = face.width, bh = face.height;
        fx.fillStyle = "#15151d"; fx.fillRect(0, 0, bw, bh);
        fx.imageSmoothingEnabled = cw > 32; fx.imageSmoothingQuality = "high";
        fx.drawImage(img, (w - cw) / 2, (h - ch) / 2, cw, ch, 0, 0, bw, bh);
        const c = canvas(64 * u, 32 * u), x = pen(c);
        x.imageSmoothingEnabled = false;
        x.drawImage(face, u, u); x.drawImage(face, 14 * u, u);
        x.drawImage(face, 0, 0, bw, 1, u, 0, bw, u);                              // Kanten
        x.drawImage(face, 0, bh - 1, bw, 1, 13 * u, 0, bw, u);
        x.drawImage(face, 0, 0, 1, bh, 0, u, u, bh);
        x.drawImage(face, bw - 1, 0, 1, bh, 13 * u, u, u, bh);
        x.fillStyle = "#4a3524"; x.fillRect(26 * u, 0, 16 * u, 12 * u);           // Griff
        return c;
    }
    function scaled(src, w, h) {
        const c = canvas(w, h), x = pen(c);
        x.imageSmoothingQuality = "high"; x.drawImage(src, 0, 0, w, h);
        return c;
    }

    // Einzelbilder einer Animation: [{ image, ms }] oder null, wenn das Bild nur eins hat.
    async function readFrames(file, still, shield) {
        const step = still.width / 2, count = still.height / step;
        if (!shield && still.width % 64 === 0 && Number.isInteger(count) && count >= 2) {
            const c = canvas(still.width, step * 2), x = pen(c), u = still.width / 64;
            x.drawImage(still, 0, 0);
            if ((u > 1 || empty(x, 0, 0, 1, 1)) && isTemplate(x, u) && isTemplate(x, u, step)) {
                return Array.from({ length: Math.min(count, 512) }, (_, i) => { const f = canvas(still.width, step); pen(f).drawImage(still, 0, -i * step); return { image: f, ms: 100 }; });
            }
        }
        if (!window.ImageDecoder || !(await ImageDecoder.isTypeSupported(file.type))) {
            if (file.type === "image/gif") throw new Error("Dieser Browser kann keine animierten Bilder lesen. Nimm Chrome oder Edge.");
            return null;
        }
        const decoder = new ImageDecoder({ data: await file.arrayBuffer(), type: file.type, preferAnimation: true });
        try {
            await decoder.completed; await decoder.tracks.ready;
            const total = decoder.tracks.selectedTrack ? decoder.tracks.selectedTrack.frameCount : 1;
            if (total < 2) return null;
            const frames = [], size = Math.min(1, 512 / Math.max(still.width, still.height));
            for (let i = 0; i < Math.min(total, 512); i++) {
                const { image } = await decoder.decode({ frameIndex: i });
                const f = canvas(Math.max(1, Math.round(still.width * size)), Math.max(1, Math.round(still.height * size)));
                pen(f).drawImage(image, 0, 0, f.width, f.height);
                frames.push({ image: size < 1 && still.width === still.height * 2 && still.width % 64 === 0 ? keep(image, still) : f, ms: Math.max(20, (image.duration || 100000) / 1000) });
                image.close();
            }
            return frames;
        } finally { decoder.close(); }
    }
    const keep = (image, still) => { const f = canvas(still.width, still.height); pen(f).drawImage(image, 0, 0); return f; }; // Vorlagen nicht verkleinern

    // Ergebnis: png = Bild (Blob), strip = alle Bilder untereinander (Blob) oder null, frames, ms je Bild
    async function convert(file, shield = false) {
        const draw = shield ? shieldTexture : texture;
        if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) throw new Error("Bitte ein Bild auswählen (PNG, JPG, GIF oder WEBP).");
        if (file.size > 25 * 1024 * 1024) throw new Error("Das Bild ist zu groß.");
        let still = null;
        try { still = await createImageBitmap(file); } catch (_) { throw new Error("Das ist kein gültiges Bild."); }
        const moving = await readFrames(file, still, shield);
        if (!moving) {
            for (let u = 32; u >= 1; u /= 2) {
                const png = await toBlob(draw(still, u === 32 && still.width !== still.height * (shield ? 1 : 2) ? 16 : u));
                if (png.size <= MAX_BYTES) return { png, strip: null, frames: 1, ms: 100 };
            }
            throw new Error("Das Bild ist zu groß.");
        }
        // Gleich lange Bilder: das kürzeste Bild gibt den Takt vor, aber höchstens 64 Bilder
        const total = moving.reduce((sum, f) => sum + f.ms, 0);
        const beat = Math.max(MIN_MS, Math.min(...moving.map(f => f.ms)));
        let count = Math.max(2, Math.min(MAX_FRAMES, Math.round(total / beat)));
        for (let u = 8; u >= 1;) {
            const ms = Math.min(5000, Math.max(MIN_MS, Math.round(total / count))), made = new Map();
            let strip = null, first = null;
            for (let i = 0, k = 0, end = moving[0].ms; i < count; i++) {
                while (i * total / count >= end && k < moving.length - 1) end += moving[++k].ms;
                if (!made.has(k)) made.set(k, draw(moving[k].image, u));
                const frame = made.get(k);
                if (!strip) { first = frame; strip = canvas(frame.width, frame.height * count); }
                pen(strip).drawImage(frame, 0, i * first.height, first.width, first.height);
            }
            const [png, all] = [await toBlob(first), await toBlob(strip)];
            if (png.size + all.size <= MAX_BYTES) return { png, strip: all, frames: count, ms };
            if (count > 32) count = Math.ceil(count / 2); else u /= 2;
        }
        throw new Error("Das Bild ist zu groß.");
    }
    return { convert };
})();
