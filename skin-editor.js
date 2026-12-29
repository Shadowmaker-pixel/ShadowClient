// Shadow Client – Skin-Editor
// 3D-Vorschau (WebGL, ohne externe Bibliotheken) + Pixel-Malen direkt auf dem Modell.
// Öffentliche API:  ShadowSkinEditor.open({ source, name, slim, onSave })
//   source : data:-URL (PNG) des Skins
//   name   : Anzeigename
//   slim   : true = schmale Arme (Alex)
//   onSave : (dataUrl, { slim }) => void
(function () {
    "use strict";

    // ───────────────────────── Mathe-Helfer ─────────────────────────
    const v3 = {
        sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
        add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
        mul: (a, k) => [a[0] * k, a[1] * k, a[2] * k],
        dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
        cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
        len: (a) => Math.hypot(a[0], a[1], a[2]),
        norm: (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }
    };
    function mat4Mul(a, b) { // column-major
        const o = new Float32Array(16);
        for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
            let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s;
        }
        return o;
    }
    function perspective(fovY, aspect, near, far) {
        const f = 1 / Math.tan(fovY / 2), nf = 1 / (near - far), o = new Float32Array(16);
        o[0] = f / aspect; o[5] = f; o[10] = (far + near) * nf; o[11] = -1; o[14] = 2 * far * near * nf; return o;
    }
    function lookAt(eye, target, up) {
        const f = v3.norm(v3.sub(target, eye)), s = v3.norm(v3.cross(f, up)), u = v3.cross(s, f), o = new Float32Array(16);
        o[0] = s[0]; o[4] = s[1]; o[8] = s[2]; o[1] = u[0]; o[5] = u[1]; o[9] = u[2];
        o[2] = -f[0]; o[6] = -f[1]; o[10] = -f[2]; o[12] = -v3.dot(s, eye); o[13] = -v3.dot(u, eye); o[14] = v3.dot(f, eye); o[15] = 1;
        return o;
    }

    // ───────────────────────── Farbe ─────────────────────────
    function hsv2rgb(h, s, v) {
        const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c; let r = 0, g = 0, b = 0;
        if (h < 60) { r = c; g = x; } else if (h < 120) { r = x; g = c; } else if (h < 180) { g = c; b = x; }
        else if (h < 240) { g = x; b = c; } else if (h < 300) { r = x; b = c; } else { r = c; b = x; }
        return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
    }
    function rgb2hsv(r, g, b) {
        r /= 255; g /= 255; b /= 255;
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn; let h = 0;
        if (d) { if (mx === r) h = 60 * (((g - b) / d) % 6); else if (mx === g) h = 60 * ((b - r) / d + 2); else h = 60 * ((r - g) / d + 4); }
        if (h < 0) h += 360;
        return [h, mx ? d / mx : 0, mx];
    }
    const toHex = (r, g, b) => "#" + [r, g, b].map(n => n.toString(16).padStart(2, "0")).join("");
    const HEX_RE = /^#?([0-9a-f]{6})$/i;

    // ───────────────────────── Modell ─────────────────────────
    function buildParts(slim) {
        const aw = slim ? 3 : 4;
        // size [w,h,d], min [x,y,z], uv Basis, uv Overlay, inflate Overlay
        return [
            { name: "head", size: [8, 8, 8], min: [-4, 24, -4], uv: [0, 0], uv2: [32, 0], inf: 0.5 },
            { name: "body", size: [8, 12, 4], min: [-4, 12, -2], uv: [16, 16], uv2: [16, 32], inf: 0.25 },
            { name: "rarm", size: [aw, 12, 4], min: [-4 - aw, 12, -2], uv: [40, 16], uv2: [40, 32], inf: 0.25 },
            { name: "larm", size: [aw, 12, 4], min: [4, 12, -2], uv: [32, 48], uv2: [48, 48], inf: 0.25 },
            { name: "rleg", size: [4, 12, 4], min: [-4, 0, -2], uv: [0, 16], uv2: [0, 32], inf: 0.25 },
            { name: "lleg", size: [4, 12, 4], min: [0, 0, -2], uv: [16, 48], uv2: [0, 48], inf: 0.25 }
        ];
    }
    // Liefert alle Flächen: Ecken (TL,TR,BR,BL), UV-Rechteck in Texeln, Ebene (0 = Basis, 1 = Overlay)
    function buildFaces(slim) {
        const faces = [];
        for (const p of buildParts(slim)) {
            const [w, h, d] = p.size;
            for (let layer = 0; layer < 2; layer++) {
                const [u, v] = layer ? p.uv2 : p.uv;
                const inf = layer ? p.inf : 0;
                const x0 = p.min[0] - inf, y0 = p.min[1] - inf, z0 = p.min[2] - inf;
                const x1 = p.min[0] + w + inf, y1 = p.min[1] + h + inf, z1 = p.min[2] + d + inf;
                const add = (c, rx, ry, rw, rh, shade) => faces.push({ c, rx, ry, rw, rh, layer, shade });
                add([[x0, y1, z1], [x1, y1, z1], [x1, y0, z1], [x0, y0, z1]], u + d, v + d, w, h, 1.0);            // vorne
                add([[x1, y1, z0], [x0, y1, z0], [x0, y0, z0], [x1, y0, z0]], u + 2 * d + w, v + d, w, h, 0.82);  // hinten
                add([[x0, y1, z0], [x0, y1, z1], [x0, y0, z1], [x0, y0, z0]], u, v + d, d, h, 0.9);               // rechte Seite (−x)
                add([[x1, y1, z1], [x1, y1, z0], [x1, y0, z0], [x1, y0, z1]], u + d + w, v + d, d, h, 0.9);       // linke Seite (+x)
                add([[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]], u + d, v, w, d, 1.08);              // oben
                add([[x0, y0, z1], [x1, y0, z1], [x1, y0, z0], [x0, y0, z0]], u + d + w, v, w, d, 0.7);           // unten
            }
        }
        return faces;
    }

    // ───────────────────────── Stil ─────────────────────────
    const CSS = `
    .sked-root{position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;background:rgba(4,4,10,.78);backdrop-filter:blur(6px);font-family:'Rajdhani',sans-serif;color:#fff}
    .sked-win{display:flex;flex-direction:column;width:calc(100vw - 24px);height:calc(100vh - 24px);border:1px solid rgba(255,255,255,.12);border-radius:18px;background:#0b0b14;box-shadow:0 30px 90px rgba(0,0,0,.6);overflow:hidden}
    .sked-head{display:flex;align-items:center;justify-content:space-between;padding:12px 18px;border-bottom:1px solid rgba(255,255,255,.08)}
    .sked-title{font-size:15px;font-weight:700;letter-spacing:3px;text-transform:uppercase;color:var(--accent,#a78bfa)}
    .sked-body{flex:1;min-height:0;display:flex}
    .sked-stage{position:relative;flex:1;min-width:0;background:radial-gradient(ellipse at 50% 40%,#161628,#07070d)}
    .sked-stage canvas{position:absolute;inset:0;width:100%;height:100%;touch-action:none}
    .sked-stage .sked-grid{z-index:0;pointer-events:none}
    .sked-stage .sked-gl{z-index:1;cursor:crosshair}
    .sked-stage #skedOv{z-index:2;pointer-events:none}
    .sked-hint{position:absolute;left:12px;bottom:10px;font-size:11px;letter-spacing:1px;color:rgba(255,255,255,.45);pointer-events:none}
    .sked-side{width:292px;flex:none;overflow-y:auto;padding:14px;border-left:1px solid rgba(255,255,255,.08);display:flex;flex-direction:column;gap:14px}
    .sked-sec-t{font-size:10px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:rgba(255,255,255,.45);margin-bottom:7px}
    .sked-row{display:flex;gap:6px;flex-wrap:wrap}
    .sked-btn{flex:1;min-width:0;padding:8px 10px;border:1px solid rgba(255,255,255,.12);border-radius:9px;background:rgba(255,255,255,.04);color:rgba(255,255,255,.8);font:700 12px 'Rajdhani',sans-serif;letter-spacing:1px;cursor:pointer;transition:background .15s,border-color .15s,color .15s}
    .sked-btn:hover{background:rgba(255,255,255,.09);color:#fff}
    .sked-btn.on{border-color:var(--accent,#a78bfa);background:rgba(167,139,250,.2);color:#fff}
    .sked-btn:disabled{opacity:.35;cursor:default}
    .sked-row.two .sked-btn{flex:1 1 calc(50% - 6px)}
    .sked-row.three .sked-btn{flex:1 1 calc(33% - 6px)}
    .sked-primary{background:linear-gradient(135deg,var(--accent,#a78bfa),#60a5fa);border:none;color:#fff}
    .sked-wheel{position:relative;width:180px;height:180px;margin:0 auto;touch-action:none}
    .sked-wheel canvas{position:absolute;inset:0;width:180px;height:180px;cursor:pointer}
    .sked-hex{display:flex;gap:8px;align-items:center}
    .sked-sw{width:38px;height:34px;border-radius:8px;border:1px solid rgba(255,255,255,.2);flex:none;background:conic-gradient(#888 25%,#555 0 50%,#888 0 75%,#555 0) 0 0/10px 10px}
    .sked-hex input[type=text]{flex:1;min-width:0;padding:8px 10px;border-radius:8px;border:1px solid rgba(255,255,255,.14);background:rgba(0,0,0,.35);color:#fff;font:700 13px monospace;letter-spacing:1px;text-transform:uppercase}
    .sked-pal{display:grid;grid-template-columns:repeat(8,1fr);gap:5px}
    .sked-pal button{aspect-ratio:1;border-radius:6px;border:1px solid rgba(255,255,255,.18);cursor:pointer;padding:0}
    .sked-pal button:hover{transform:scale(1.12)}
    .sked-range{display:flex;align-items:center;gap:10px}
    .sked-range input{flex:1;accent-color:var(--accent,#a78bfa)}
    .sked-range b{min-width:34px;text-align:right;font-size:13px}
    .sked-foot{display:flex;gap:10px;padding:12px 18px;border-top:1px solid rgba(255,255,255,.08);align-items:center}
    .sked-foot .sked-btn{flex:none;padding:10px 20px}
    .sked-msg{flex:1;font-size:12px;color:rgba(255,255,255,.55);letter-spacing:.5px}
    @media (max-width:820px){.sked-body{flex-direction:column}.sked-side{width:auto;border-left:none;border-top:1px solid rgba(255,255,255,.08);max-height:46%}}
    `;

    const SWATCHES = ["#000000", "#ffffff", "#7f7f7f", "#4b2e1e", "#c68642", "#f1c27d", "#ffdbac", "#e53935", "#fb8c00", "#fdd835", "#43a047", "#00897b", "#1e88e5", "#3949ab", "#8e24aa", "#d81b60"];

    // ───────────────────────── Editor ─────────────────────────
    let active = null;

    function open(opts) {
        if (active) return;
        injectStyle();
        const ed = new Editor(opts || {});
        active = ed;
        ed.start().catch((err) => { ed.fail(err); });
    }

    function injectStyle() {
        if (document.getElementById("sked-style")) return;
        const st = document.createElement("style"); st.id = "sked-style"; st.textContent = CSS; document.head.appendChild(st);
    }

    class Editor {
        constructor(o) {
            this.opts = o;
            this.slim = !!o.slim;
            this.name = String(o.name || "Skin");
            this.pixels = new Uint8ClampedArray(64 * 64 * 4);
            this.undo = []; this.redo = []; this.dirty = false;
            this.tool = "brush"; this.brush = 1;
            this.layer = 0; this.showOverlay = true;
            this.hsv = [265, 0.5, 0.98]; this.recent = [];
            this.yaw = 0.55; this.pitch = 0.18; this.dist = 78; this.auto = false;
            this.faces = buildFaces(this.slim);
            this.hover = null; this.painting = false; this.rotating = false; this.lastPos = null; this.stroke = null;
            this.needsRender = true; this.destroyed = false;
            this.onPerformanceModeChange = () => { if (!this.destroyed) this.requestRender(); };
            document.addEventListener("shadow-performance-mode", this.onPerformanceModeChange);
            document.addEventListener("visibilitychange", this.onPerformanceModeChange);
        }

        // ── Start ──
        async start() {
            await this.loadSource(this.opts.source);
            this.buildDom();
            this.initGL();
            this.initWheel();
            this.bind();
            this.updateColorUi();
            this.rebuildGeometry();
            this.requestRender();
        }

        fail(err) {
            active = null;
            const msg = (err && err.message) || "Editor konnte nicht gestartet werden";
            if (this.root) this.root.remove();
            if (typeof this.opts.onError === "function") this.opts.onError(msg); else alert(msg);
        }

        loadSource(src) {
            return new Promise((resolve, reject) => {
                if (!src) { this.pixels.fill(0); return resolve(); }
                if (!/^data:image\/png;base64,/i.test(String(src))) return reject(new Error("Ungültige Skin-Quelle"));
                const img = new Image();
                img.onload = () => {
                    const w = img.naturalWidth, h = img.naturalHeight;
                    if (w < 64 || (h !== w && h * 2 !== w) || w > 1024) return reject(new Error("Ungültiges Skin-Format (64×64 oder 64×32 erwartet)"));
                    const c = document.createElement("canvas"); c.width = 64; c.height = 64;
                    const ctx = c.getContext("2d", { willReadFrequently: true });
                    ctx.imageSmoothingEnabled = false;
                    const legacy = h * 2 === w;
                    ctx.drawImage(img, 0, 0, w, legacy ? h : h, 0, 0, 64, legacy ? 32 : 64);
                    if (legacy) this.upgradeLegacy(ctx);
                    this.pixels.set(ctx.getImageData(0, 0, 64, 64).data);
                    resolve();
                };
                img.onerror = () => reject(new Error("Skin-Bild konnte nicht gelesen werden"));
                img.src = src;
            });
        }
        // 64×32 → 64×64: rechte Gliedmaßen gespiegelt nach links kopieren
        upgradeLegacy(ctx) {
            const flip = (sx, sy, w, h, dx, dy) => {
                const id = ctx.getImageData(sx, sy, w, h), out = ctx.createImageData(w, h);
                for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
                    const a = (y * w + x) * 4, b = (y * w + (w - 1 - x)) * 4;
                    out.data[a] = id.data[b]; out.data[a + 1] = id.data[b + 1]; out.data[a + 2] = id.data[b + 2]; out.data[a + 3] = id.data[b + 3];
                }
                ctx.putImageData(out, dx, dy);
            };
            const limb = (u, v, du, dv) => {
                flip(u + 4, v, 4, 4, du + 4, dv); flip(u + 8, v, 4, 4, du + 8, dv);
                flip(u, v + 4, 4, 12, du + 8, dv + 4); flip(u + 4, v + 4, 4, 12, du + 4, dv + 4);
                flip(u + 8, v + 4, 4, 12, du, dv + 4); flip(u + 12, v + 4, 4, 12, du + 12, dv + 4);
            };
            limb(0, 16, 16, 48); limb(40, 16, 32, 48);
        }

        // ── DOM ──
        buildDom() {
            const root = document.createElement("div");
            root.className = "sked-root"; root.setAttribute("data-no-i18n", ""); root.setAttribute("role", "dialog"); root.setAttribute("aria-label", "Skin-Editor");
            root.innerHTML = `
            <div class="sked-win">
              <div class="sked-head"><div class="sked-title">Skin-Editor · <span id="skedName"></span></div><button class="sked-btn" id="skedClose" style="flex:none;padding:6px 12px" title="Schließen (Esc)">✕</button></div>
              <div class="sked-body">
                <div class="sked-stage" id="skedStage">
                  <canvas class="sked-grid" id="skedGrid" aria-hidden="true"></canvas>
                  <canvas class="sked-gl" id="skedGl"></canvas>
                  <canvas id="skedOv" style="pointer-events:none"></canvas>
                  <div class="sked-hint">Links: malen · Rechts ziehen: drehen · Mausrad: zoomen</div>
                </div>
                <div class="sked-side">
                  <div><div class="sked-sec-t">Werkzeug</div><div class="sked-row two">
                    <button class="sked-btn" data-tool="brush" title="Pinsel (B)">✎ Pinsel</button>
                    <button class="sked-btn" data-tool="eraser" title="Radierer (E)">⌫ Radierer</button>
                    <button class="sked-btn" data-tool="picker" title="Pipette (I)">⌖ Pipette</button>
                    <button class="sked-btn" data-tool="rotate" title="Drehen (H)">⟳ Drehen</button></div></div>
                  <div><div class="sked-sec-t">Farbe</div>
                    <div class="sked-wheel" id="skedWheel"><canvas id="skedRing" width="180" height="180"></canvas><canvas id="skedSv" width="180" height="180"></canvas></div>
                    <div class="sked-hex" style="margin-top:10px"><span class="sked-sw" id="skedSw"></span><input type="text" id="skedHex" maxlength="7" spellcheck="false" aria-label="Hex-Farbe"></div>
                    <div class="sked-pal" id="skedPal" style="margin-top:10px"></div></div>
                  <div><div class="sked-sec-t">Pinselgröße</div>
                    <div class="sked-range"><input type="range" id="skedBrush" min="1" max="8" step="1" value="1"><b id="skedBrushVal">1 px</b></div></div>
                  <div><div class="sked-sec-t">Ebene</div><div class="sked-row">
                    <button class="sked-btn" id="skedLayer0">Basis</button><button class="sked-btn" id="skedLayer1">Overlay</button></div>
                    <div class="sked-row" style="margin-top:6px"><button class="sked-btn" id="skedShowOv">Overlay anzeigen</button></div></div>
                  <div><div class="sked-sec-t">Modell</div><div class="sked-row">
                    <button class="sked-btn" id="skedClassic">Classic</button><button class="sked-btn" id="skedSlim">Slim</button></div></div>
                  <div><div class="sked-sec-t">Ansicht</div><div class="sked-row three">
                    <button class="sked-btn" data-view="front">Vorne</button><button class="sked-btn" data-view="back">Hinten</button>
                    <button class="sked-btn" data-view="left">Links</button><button class="sked-btn" data-view="right">Rechts</button>
                    <button class="sked-btn" data-view="top">Oben</button><button class="sked-btn" id="skedAuto">Auto-Drehen</button></div></div>
                  <div><div class="sked-sec-t">Verlauf</div><div class="sked-row">
                    <button class="sked-btn" id="skedUndo" title="Rückgängig (Strg+Z)">↶ Zurück</button><button class="sked-btn" id="skedRedo" title="Wiederholen (Strg+Y)">↷ Vor</button></div></div>
                </div>
              </div>
              <div class="sked-foot"><div class="sked-msg" id="skedMsg"></div>
                <button class="sked-btn" id="skedCancel">Abbrechen</button><button class="sked-btn sked-primary" id="skedSave">💾 Als neuen Skin speichern</button></div>
            </div>`;
            document.body.appendChild(root);
            this.root = root;
            this.$ = (id) => root.querySelector("#" + id);
            this.$("skedName").textContent = this.name;
            const pal = this.$("skedPal");
            SWATCHES.forEach(c => { const b = document.createElement("button"); b.style.background = c; b.title = c; b.type = "button"; b.dataset.color = c; pal.appendChild(b); });
            this.refreshButtons();
        }

        say(msg) { const m = this.$("skedMsg"); if (m) m.textContent = msg || ""; }

        refreshButtons() {
            this.root.querySelectorAll("[data-tool]").forEach(b => b.classList.toggle("on", b.dataset.tool === this.tool));
            this.$("skedLayer0").classList.toggle("on", this.layer === 0);
            this.$("skedLayer1").classList.toggle("on", this.layer === 1);
            this.$("skedShowOv").classList.toggle("on", this.showOverlay);
            this.$("skedClassic").classList.toggle("on", !this.slim);
            this.$("skedSlim").classList.toggle("on", this.slim);
            this.$("skedAuto").classList.toggle("on", this.auto);
            this.$("skedUndo").disabled = !this.undo.length;
            this.$("skedRedo").disabled = !this.redo.length;
            this.$("skedBrushVal").textContent = this.brush + " px";
        }

        // ── WebGL ──
        initGL() {
            const canvas = this.$("skedGl");
            const gl = canvas.getContext("webgl", { antialias: true, alpha: true, premultipliedAlpha: false }) || canvas.getContext("experimental-webgl");
            if (!gl) throw new Error("WebGL ist nicht verfügbar – der Editor kann nicht geöffnet werden.");
            this.gl = gl;
            const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error("Shader: " + gl.getShaderInfoLog(s)); return s; };
            const prog = gl.createProgram();
            gl.attachShader(prog, sh(gl.VERTEX_SHADER, "attribute vec3 aPos;attribute vec2 aUV;attribute float aShade;uniform mat4 uMVP;varying vec2 vUV;varying float vShade;void main(){vUV=aUV;vShade=aShade;gl_Position=uMVP*vec4(aPos,1.0);}"));
            gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, "precision mediump float;uniform sampler2D uTex;varying vec2 vUV;varying float vShade;void main(){vec4 c=texture2D(uTex,vUV);if(c.a<0.02)discard;gl_FragColor=vec4(c.rgb*vShade,c.a);}"));
            gl.linkProgram(prog);
            if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error("Shader-Link fehlgeschlagen");
            gl.useProgram(prog);
            this.prog = prog;
            this.loc = { pos: gl.getAttribLocation(prog, "aPos"), uv: gl.getAttribLocation(prog, "aUV"), shade: gl.getAttribLocation(prog, "aShade"), mvp: gl.getUniformLocation(prog, "uMVP"), tex: gl.getUniformLocation(prog, "uTex") };
            this.tex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, this.tex);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 64, 64, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(this.pixels.buffer));
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            this.buf = gl.createBuffer();
            gl.enable(gl.DEPTH_TEST); gl.enable(gl.CULL_FACE); gl.frontFace(gl.CW); gl.cullFace(gl.BACK); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
            gl.clearColor(0, 0, 0, 0);
        }

        rebuildGeometry() {
            const gl = this.gl, data = [];
            const idx = [];
            // Basis zuerst, Overlay danach (Transparenz)
            const order = this.faces.map((f, i) => i).sort((a, b) => this.faces[a].layer - this.faces[b].layer);
            this.drawRanges = { base: [0, 0], over: [0, 0] };
            let count = 0;
            for (const li of [0, 1]) {
                const start = count;
                for (const i of order) {
                    const f = this.faces[i]; if (f.layer !== li) continue;
                    const u0 = f.rx / 64, v0 = f.ry / 64, u1 = (f.rx + f.rw) / 64, v1 = (f.ry + f.rh) / 64;
                    const uv = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
                    for (const k of [0, 1, 2, 0, 2, 3]) data.push(f.c[k][0], f.c[k][1], f.c[k][2], uv[k][0], uv[k][1], f.shade);
                    count += 6;
                }
                this.drawRanges[li ? "over" : "base"] = [start, count - start];
            }
            gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
            this.requestRender();
        }

        uploadTexture() {
            const gl = this.gl; gl.bindTexture(gl.TEXTURE_2D, this.tex);
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(this.pixels.buffer));
            this.requestRender();
        }

        camera() {
            const target = [0, 16, 0], cp = Math.cos(this.pitch);
            const eye = [target[0] + this.dist * cp * Math.sin(this.yaw), target[1] + this.dist * Math.sin(this.pitch), target[2] + this.dist * cp * Math.cos(this.yaw)];
            const stage = this.$("skedStage"), aspect = Math.max(0.1, stage.clientWidth / Math.max(1, stage.clientHeight));
            const fov = 0.62;
            const view = lookAt(eye, target, [0, 1, 0]), proj = perspective(fov, aspect, 1, 400);
            const f = v3.norm(v3.sub(target, eye)), r = v3.norm(v3.cross(f, [0, 1, 0])), u = v3.cross(r, f);
            return { eye, mvp: mat4Mul(proj, view), f, r, u, tanH: Math.tan(fov / 2), aspect };
        }

        render() {
            const gl = this.gl, stage = this.$("skedStage"), dpr = Math.min(2, window.devicePixelRatio || 1);
            const w = Math.max(1, Math.round(stage.clientWidth * dpr)), h = Math.max(1, Math.round(stage.clientHeight * dpr));
            const c = this.$("skedGl"), o = this.$("skedOv"), grid = this.$("skedGrid");
            if (c.width !== w || c.height !== h || o.width !== w || o.height !== h || grid.width !== w || grid.height !== h) {
                c.width = w; c.height = h; o.width = w; o.height = h; grid.width = w; grid.height = h;
            }
            const cam = this.camera(); this.cam = cam;
            this.drawGroundGrid(grid, dpr, cam);
            gl.viewport(0, 0, w, h);
            gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
            gl.useProgram(this.prog);
            gl.uniformMatrix4fv(this.loc.mvp, false, cam.mvp);
            gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.tex); gl.uniform1i(this.loc.tex, 0);
            gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
            const S = 24;
            gl.enableVertexAttribArray(this.loc.pos); gl.vertexAttribPointer(this.loc.pos, 3, gl.FLOAT, false, S, 0);
            gl.enableVertexAttribArray(this.loc.uv); gl.vertexAttribPointer(this.loc.uv, 2, gl.FLOAT, false, S, 12);
            gl.enableVertexAttribArray(this.loc.shade); gl.vertexAttribPointer(this.loc.shade, 1, gl.FLOAT, false, S, 20);
            gl.drawArrays(gl.TRIANGLES, this.drawRanges.base[0], this.drawRanges.base[1]);
            if (this.showOverlay) gl.drawArrays(gl.TRIANGLES, this.drawRanges.over[0], this.drawRanges.over[1]);
            this.drawCursor(o, dpr);
        }

        drawGroundGrid(canvas, dpr, cam) {
            const ctx = canvas.getContext("2d");
            if (!ctx) return;
            const w = canvas.width, h = canvas.height, groundY = -0.08, extent = 28, step = 4;
            ctx.clearRect(0, 0, w, h);

            // Project the floor plane with the same camera as the player so the grid
            // stays directly beneath the feet while the model is rotated or zoomed.
            const m = cam.mvp;
            const projectGround = (x, z) => {
                const y = groundY;
                const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
                const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
                const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
                if (!Number.isFinite(cw) || cw <= 0.001) return null;
                return [(cx / cw * 0.5 + 0.5) * w, (1 - (cy / cw * 0.5 + 0.5)) * h];
            };
            const drawLine = (a, b, color, width, alpha = 1) => {
                const p1 = projectGround(a[0], a[1]), p2 = projectGround(b[0], b[1]);
                if (!p1 || !p2) return;
                ctx.globalAlpha = alpha; ctx.strokeStyle = color; ctx.lineWidth = width * dpr;
                ctx.beginPath(); ctx.moveTo(p1[0], p1[1]); ctx.lineTo(p2[0], p2[1]); ctx.stroke();
            };

            const corners = [
                projectGround(-extent, -extent), projectGround(extent, -extent),
                projectGround(extent, extent), projectGround(-extent, extent)
            ];
            if (corners.every(Boolean)) {
                ctx.beginPath(); ctx.moveTo(corners[0][0], corners[0][1]);
                for (let i = 1; i < corners.length; i++) ctx.lineTo(corners[i][0], corners[i][1]);
                ctx.closePath(); ctx.fillStyle = "rgba(8,10,20,.20)"; ctx.fill();
                ctx.strokeStyle = "rgba(210,220,245,.20)"; ctx.lineWidth = 1.1 * dpr; ctx.stroke();
            }

            ctx.lineCap = "round"; ctx.lineJoin = "round";
            for (let n = -extent; n <= extent; n += step) {
                const axis = n === 0;
                const major = axis || Math.abs(n) % 16 === 0;
                const color = axis ? (getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#a78bfa") : "rgba(210,220,245,.72)";
                const alpha = axis ? .55 : (major ? .34 : .18);
                const width = axis ? 1.35 : (major ? 1.0 : .75);
                drawLine([n, -extent], [n, extent], color, width, alpha);
                drawLine([-extent, n], [extent, n], color, width, alpha);
            }
            ctx.globalAlpha = 1;
        }

        project(p) {
            const m = this.cam.mvp, x = p[0], y = p[1], z = p[2];
            const cx = m[0] * x + m[4] * y + m[8] * z + m[12], cy = m[1] * x + m[5] * y + m[9] * z + m[13], cw = m[3] * x + m[7] * y + m[11] * z + m[15];
            const o = this.$("skedOv");
            return [(cx / cw * 0.5 + 0.5) * o.width, (1 - (cy / cw * 0.5 + 0.5)) * o.height];
        }

        drawCursor(canvas, dpr) {
            const ctx = canvas.getContext("2d"); ctx.clearRect(0, 0, canvas.width, canvas.height);
            const hv = this.hover; if (!hv || this.rotating) return;
            const f = hv.face, e1 = v3.sub(f.c[1], f.c[0]), e2 = v3.sub(f.c[3], f.c[0]);
            const rect = this.brushRect(hv.tx, hv.ty, f);
            const pt = (tx, ty) => v3.add(v3.add(f.c[0], v3.mul(e1, (tx - f.rx) / f.rw)), v3.mul(e2, (ty - f.ry) / f.rh));
            const q = [pt(rect.x0, rect.y0), pt(rect.x1 + 1, rect.y0), pt(rect.x1 + 1, rect.y1 + 1), pt(rect.x0, rect.y1 + 1)].map(p => this.project(p));
            ctx.lineWidth = 2 * dpr; ctx.strokeStyle = "rgba(255,255,255,.95)";
            ctx.beginPath(); ctx.moveTo(q[0][0], q[0][1]); for (let i = 1; i < 4; i++) ctx.lineTo(q[i][0], q[i][1]); ctx.closePath(); ctx.stroke();
            ctx.lineWidth = 1 * dpr; ctx.strokeStyle = "rgba(0,0,0,.8)"; ctx.stroke();
        }

        requestRender() {
            this.needsRender = true;
            if (!this.destroyed && !this.raf) this.raf = requestAnimationFrame(() => this.loop());
        }

        loop() {
            this.raf = 0;
            if (this.destroyed) return;
            const performanceMode = !!(document.body && document.body.classList.contains("performance-mode"));
            if (this.auto && !this.painting && !performanceMode) { this.yaw += 0.008; this.needsRender = true; }
            if (this.needsRender) {
                this.needsRender = false;
                try { this.render(); } catch (e) { /* Rendering-Fehler nicht eskalieren */ }
            }
            // Im statischen Zustand wird nur nach echten Änderungen neu gerendert.
            if (this.auto && !this.painting && !performanceMode && !document.hidden) this.raf = requestAnimationFrame(() => this.loop());
        }

        // ── Picking ──
        ray(ev) {
            const c = this.$("skedGl"), r = c.getBoundingClientRect();
            const nx = ((ev.clientX - r.left) / r.width) * 2 - 1, ny = 1 - ((ev.clientY - r.top) / r.height) * 2;
            const cam = this.cam || this.camera();
            const dir = v3.norm(v3.add(v3.add(cam.f, v3.mul(cam.r, nx * cam.tanH * cam.aspect)), v3.mul(cam.u, ny * cam.tanH)));
            return { o: cam.eye, d: dir };
        }
        pick(ev) {
            const { o, d } = this.ray(ev); let best = null;
            for (const f of this.faces) {
                if (f.layer !== this.layer) continue;
                if (f.layer === 1 && !this.showOverlay) continue;
                const e1 = v3.sub(f.c[1], f.c[0]), e2 = v3.sub(f.c[3], f.c[0]), n = v3.cross(e1, e2), dn = v3.dot(d, n);
                if (Math.abs(dn) < 1e-9) continue;
                const t = v3.dot(v3.sub(f.c[0], o), n) / dn; if (t <= 0) continue;
                const hp = v3.sub(v3.add(o, v3.mul(d, t)), f.c[0]);
                const s = v3.dot(hp, e1) / v3.dot(e1, e1), tt = v3.dot(hp, e2) / v3.dot(e2, e2);
                if (s < 0 || s >= 1 || tt < 0 || tt >= 1) continue;
                if (!best || t < best.t) best = { t, face: f, tx: f.rx + Math.min(f.rw - 1, Math.floor(s * f.rw)), ty: f.ry + Math.min(f.rh - 1, Math.floor(tt * f.rh)) };
            }
            return best;
        }
        brushRect(tx, ty, f) {
            const n = this.tool === "picker" ? 1 : this.brush, lo = -Math.floor((n - 1) / 2);
            const x0 = Math.max(f.rx, tx + lo), y0 = Math.max(f.ry, ty + lo);
            const x1 = Math.min(f.rx + f.rw - 1, tx + lo + n - 1), y1 = Math.min(f.ry + f.rh - 1, ty + lo + n - 1);
            return { x0, y0, x1, y1, n, lo };
        }

        // ── Malen ──
        applyAt(hit) {
            const f = hit.face;
            if (this.tool === "picker") {
                const i = (hit.ty * 64 + hit.tx) * 4;
                if (this.pixels[i + 3] === 0) { this.say("Dieser Pixel ist transparent."); return; }
                this.hsv = rgb2hsv(this.pixels[i], this.pixels[i + 1], this.pixels[i + 2]); this.updateColorUi(); this.drawSv();
                return;
            }
            const r = this.brushRect(hit.tx, hit.ty, f), rgb = hsv2rgb(...this.hsv), erase = this.tool === "eraser";
            const cxm = hit.tx + r.lo + (r.n - 1) / 2, cym = hit.ty + r.lo + (r.n - 1) / 2, rad = r.n / 2;
            let changed = false;
            for (let y = r.y0; y <= r.y1; y++) for (let x = r.x0; x <= r.x1; x++) {
                const i = (y * 64 + x) * 4;
                if (erase) {
                    if (this.pixels[i + 3] !== 0) { this.save(); this.pixels[i + 3] = 0; changed = true; }
                } else if (this.pixels[i] !== rgb[0] || this.pixels[i + 1] !== rgb[1] || this.pixels[i + 2] !== rgb[2] || this.pixels[i + 3] !== 255) {
                    this.save(); this.pixels[i] = rgb[0]; this.pixels[i + 1] = rgb[1]; this.pixels[i + 2] = rgb[2]; this.pixels[i + 3] = 255; changed = true;
                }
            }
            if (changed) { this.dirty = true; this.uploadTexture(); }
        }
        // Strich-Schnappschuss (einmal pro Mausstrich, vor der ersten Änderung)
        save() { if (this.stroke) return; this.stroke = new Uint8ClampedArray(this.pixels); }
        endStroke() {
            if (this.stroke) { this.undo.push(this.stroke); if (this.undo.length > 40) this.undo.shift(); this.redo.length = 0; this.stroke = null; this.refreshButtons(); }
            this.pushRecent();
        }
        pushRecent() {
            if (this.tool !== "brush") return;
            const hex = toHex(...hsv2rgb(...this.hsv));
            if (this.recent[0] === hex) return;
            this.recent = [hex, ...this.recent.filter(c => c !== hex)].slice(0, 8);
            const pal = this.$("skedPal");
            pal.querySelectorAll("[data-recent]").forEach(b => b.remove());
            // Zuletzt benutzte Farben hinten anhängen
            this.recent.forEach(c => { const b = document.createElement("button"); b.type = "button"; b.dataset.recent = "1"; b.dataset.color = c; b.title = c; b.style.background = c; pal.appendChild(b); });
        }
        doUndo(fromRedo) {
            const from = fromRedo ? this.redo : this.undo, to = fromRedo ? this.undo : this.redo;
            if (!from.length) return;
            to.push(new Uint8ClampedArray(this.pixels)); this.pixels.set(from.pop());
            this.dirty = true; this.uploadTexture(); this.refreshButtons();
        }

        // ── Farbrad ──
        initWheel() {
            const ring = this.$("skedRing"), ctx = ring.getContext("2d"), img = ctx.createImageData(180, 180);
            for (let y = 0; y < 180; y++) for (let x = 0; x < 180; x++) {
                const dx = x - 90 + 0.5, dy = y - 90 + 0.5, r = Math.hypot(dx, dy), i = (y * 180 + x) * 4;
                if (r > 90 || r < 73) continue;
                const h = (Math.atan2(dy, dx) * 180 / Math.PI + 360) % 360, c = hsv2rgb(h, 1, 1);
                const edge = Math.min(1, Math.max(0, Math.min(90 - r, r - 73) + 0.5));
                img.data[i] = c[0]; img.data[i + 1] = c[1]; img.data[i + 2] = c[2]; img.data[i + 3] = Math.round(255 * edge);
            }
            ctx.putImageData(img, 0, 0);
            this.drawSv();
        }
        drawSv() {
            const cv = this.$("skedSv"), ctx = cv.getContext("2d"), S = 100, off = 40;
            ctx.clearRect(0, 0, 180, 180);
            const img = ctx.createImageData(S, S);
            for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
                const c = hsv2rgb(this.hsv[0], x / (S - 1), 1 - y / (S - 1)), i = (y * S + x) * 4;
                img.data[i] = c[0]; img.data[i + 1] = c[1]; img.data[i + 2] = c[2]; img.data[i + 3] = 255;
            }
            ctx.putImageData(img, off, off);
            // Marker
            const mx = off + this.hsv[1] * (S - 1), my = off + (1 - this.hsv[2]) * (S - 1);
            ctx.lineWidth = 2; ctx.strokeStyle = "#fff"; ctx.beginPath(); ctx.arc(mx, my, 5, 0, 7); ctx.stroke();
            ctx.lineWidth = 1; ctx.strokeStyle = "#000"; ctx.beginPath(); ctx.arc(mx, my, 6.5, 0, 7); ctx.stroke();
            const a = this.hsv[0] * Math.PI / 180, rx = 90 + Math.cos(a) * 81.5, ry = 90 + Math.sin(a) * 81.5;
            ctx.lineWidth = 2; ctx.strokeStyle = "#fff"; ctx.beginPath(); ctx.arc(rx, ry, 6, 0, 7); ctx.stroke();
            ctx.lineWidth = 1; ctx.strokeStyle = "#000"; ctx.beginPath(); ctx.arc(rx, ry, 7.5, 0, 7); ctx.stroke();
        }
        updateColorUi() {
            const c = hsv2rgb(...this.hsv), hex = toHex(...c);
            this.$("skedSw").style.background = hex;
            const inp = this.$("skedHex"); if (document.activeElement !== inp) inp.value = hex.toUpperCase();
            this.drawSv();
        }
        wheelPointer(ev) {
            const cv = this.$("skedSv"), r = cv.getBoundingClientRect(), sc = 180 / r.width;
            const x = (ev.clientX - r.left) * sc, y = (ev.clientY - r.top) * sc;
            if (this.wheelMode === "hue") {
                this.hsv[0] = (Math.atan2(y - 90, x - 90) * 180 / Math.PI + 360) % 360;
            } else if (this.wheelMode === "sv") {
                this.hsv[1] = Math.min(1, Math.max(0, (x - 40) / 99)); this.hsv[2] = 1 - Math.min(1, Math.max(0, (y - 40) / 99));
            }
            this.updateColorUi();
        }

        // ── Events ──
        bind() {
            const R = this.root, gl = this.$("skedGl");
            this.onKey = (e) => {
                if (e.target && e.target.id === "skedHex") { if (e.key === "Escape") e.target.blur(); e.stopPropagation(); return; }
                const k = e.key.toLowerCase();
                if (k === "escape") { e.preventDefault(); this.close(); }
                else if ((e.ctrlKey || e.metaKey) && k === "z") { e.preventDefault(); this.doUndo(e.shiftKey); }
                else if ((e.ctrlKey || e.metaKey) && k === "y") { e.preventDefault(); this.doUndo(true); }
                else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
                    const map = { b: "brush", e: "eraser", i: "picker", h: "rotate" };
                    if (map[k]) { this.tool = map[k]; this.refreshButtons(); }
                    else if (k === "[") { this.setBrush(this.brush - 1); } else if (k === "]") { this.setBrush(this.brush + 1); }
                }
                e.stopPropagation();
            };
            window.addEventListener("keydown", this.onKey, true);
            this.onResize = () => this.requestRender();
            window.addEventListener("resize", this.onResize);

            R.querySelector("#skedClose").onclick = () => this.close();
            R.querySelector("#skedCancel").onclick = () => this.close();
            R.querySelector("#skedSave").onclick = () => this.saveAndClose();
            R.querySelectorAll("[data-tool]").forEach(b => b.onclick = () => { this.tool = b.dataset.tool; this.refreshButtons(); });
            this.$("skedLayer0").onclick = () => { this.layer = 0; this.refreshButtons(); this.hover = null; };
            this.$("skedLayer1").onclick = () => { this.layer = 1; this.showOverlay = true; this.refreshButtons(); this.requestRender(); this.hover = null; };
            this.$("skedShowOv").onclick = () => { this.showOverlay = !this.showOverlay; if (!this.showOverlay && this.layer === 1) this.layer = 0; this.refreshButtons(); this.requestRender(); };
            this.$("skedClassic").onclick = () => this.setSlim(false);
            this.$("skedSlim").onclick = () => this.setSlim(true);
            this.$("skedBrush").oninput = (e) => this.setBrush(parseInt(e.target.value, 10));
            this.$("skedAuto").onclick = () => { this.auto = !this.auto; this.refreshButtons(); this.requestRender(); };
            this.$("skedUndo").onclick = () => this.doUndo(false);
            this.$("skedRedo").onclick = () => this.doUndo(true);
            R.querySelectorAll("[data-view]").forEach(b => b.onclick = () => {
                const v = { front: [0, 0.12], back: [Math.PI, 0.12], left: [Math.PI / 2, 0.1], right: [-Math.PI / 2, 0.1], top: [0, 1.45] }[b.dataset.view];
                this.yaw = v[0]; this.pitch = v[1]; this.auto = false; this.refreshButtons(); this.requestRender();
            });
            this.$("skedPal").addEventListener("click", (e) => {
                const b = e.target.closest("button[data-color]"); if (!b) return;
                const m = HEX_RE.exec(b.dataset.color); if (!m) return;
                const n = parseInt(m[1], 16); this.hsv = rgb2hsv((n >> 16) & 255, (n >> 8) & 255, n & 255); this.tool = this.tool === "eraser" || this.tool === "picker" ? "brush" : this.tool; this.refreshButtons(); this.updateColorUi();
            });
            const hex = this.$("skedHex");
            hex.addEventListener("input", () => { const m = HEX_RE.exec(hex.value.trim()); if (m) { const n = parseInt(m[1], 16); this.hsv = rgb2hsv((n >> 16) & 255, (n >> 8) & 255, n & 255); this.drawSv(); this.$("skedSw").style.background = "#" + m[1]; } });
            hex.addEventListener("blur", () => this.updateColorUi());
            const wheel = this.$("skedWheel");
            wheel.addEventListener("pointerdown", (e) => {
                const r = this.$("skedSv").getBoundingClientRect(), sc = 180 / r.width, x = (e.clientX - r.left) * sc, y = (e.clientY - r.top) * sc, d = Math.hypot(x - 90, y - 90);
                if (d >= 70 && d <= 92) this.wheelMode = "hue"; else if (x >= 38 && x <= 142 && y >= 38 && y <= 142) this.wheelMode = "sv"; else return;
                wheel.setPointerCapture(e.pointerId); this.wheelPointer(e);
            });
            wheel.addEventListener("pointermove", (e) => { if (this.wheelMode && wheel.hasPointerCapture(e.pointerId)) this.wheelPointer(e); });
            const endWheel = () => { this.wheelMode = null; };
            wheel.addEventListener("pointerup", endWheel); wheel.addEventListener("pointercancel", endWheel);

            gl.addEventListener("contextmenu", (e) => e.preventDefault());
            gl.addEventListener("pointerdown", (e) => {
                gl.setPointerCapture(e.pointerId); this.lastPos = [e.clientX, e.clientY];
                if (e.button === 2 || e.button === 1 || this.tool === "rotate") { this.rotating = true; this.hover = null; this.requestRender(); return; }
                if (e.button !== 0) return;
                this.painting = true; this.stroke = null;
                const hit = this.pick(e); if (hit) { this.hover = hit; this.applyAt(hit); }
            });
            gl.addEventListener("pointermove", (e) => {
                if (this.rotating) {
                    const dx = e.clientX - this.lastPos[0], dy = e.clientY - this.lastPos[1]; this.lastPos = [e.clientX, e.clientY];
                    this.yaw -= dx * 0.01; this.pitch = Math.max(-1.45, Math.min(1.45, this.pitch + dy * 0.01)); this.requestRender(); return;
                }
                const hit = this.tool === "rotate" ? null : this.pick(e);
                this.hover = hit; this.requestRender();
                if (this.painting && hit) this.applyAt(hit);
            });
            const up = (e) => {
                if (this.painting) { this.painting = false; this.endStroke(); }
                this.rotating = false; this.stroke = this.painting ? this.stroke : null;
                this.requestRender();
                try { gl.releasePointerCapture(e.pointerId); } catch (_) {}
            };
            gl.addEventListener("pointerup", up); gl.addEventListener("pointercancel", up);
            gl.addEventListener("pointerleave", () => { if (!this.painting) { this.hover = null; this.requestRender(); } });
            gl.addEventListener("wheel", (e) => { e.preventDefault(); this.dist = Math.max(40, Math.min(150, this.dist * (e.deltaY > 0 ? 1.08 : 0.92))); this.requestRender(); }, { passive: false });
            this.refreshButtons();
        }

        setBrush(n) { this.brush = Math.max(1, Math.min(8, n | 0)); this.$("skedBrush").value = this.brush; this.refreshButtons(); this.requestRender(); }
        setSlim(v) { this.slim = !!v; this.faces = buildFaces(this.slim); this.rebuildGeometry(); this.dirty = true; this.refreshButtons(); }

        // ── Beenden ──
        toDataUrl() {
            const c = document.createElement("canvas"); c.width = 64; c.height = 64;
            const ctx = c.getContext("2d"); ctx.putImageData(new ImageData(new Uint8ClampedArray(this.pixels), 64, 64), 0, 0);
            return c.toDataURL("image/png");
        }
        saveAndClose() {
            try {
                const url = this.toDataUrl();
                if (typeof this.opts.onSave === "function") this.opts.onSave(url, { slim: this.slim });
            } finally { this.destroy(); }
        }
        close() {
            if (this.dirty && !confirm("Ungespeicherte Änderungen verwerfen?")) return;
            this.destroy();
        }
        destroy() {
            this.destroyed = true; active = null;
            cancelAnimationFrame(this.raf);
            window.removeEventListener("keydown", this.onKey, true); window.removeEventListener("resize", this.onResize);
            document.removeEventListener("shadow-performance-mode", this.onPerformanceModeChange);
            document.removeEventListener("visibilitychange", this.onPerformanceModeChange);
            try { const ext = this.gl.getExtension("WEBGL_lose_context"); if (ext) ext.loseContext(); } catch (_) {}
            if (this.root) this.root.remove();
            if (typeof this.opts.onClose === "function") this.opts.onClose();
        }
    }

    window.ShadowSkinEditor = { open, _internals: { buildFaces, hsv2rgb, rgb2hsv } };
})();
