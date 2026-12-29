// Shadow Client <-> Hytale navigation.
// Ablauf: Das S gleitet in die Mitte, löst sich im Licht auf und das Hytale-Logo wird daraus scharf.
// Die Seiten blenden dabei nur über. Alles läuft über transform/opacity/filter auf eigenen Ebenen (GPU).
(function () {
    "use strict";
    if (window.EdgeNav) return;

    const OPEN_MS = 1300;
    const CLOSE_MS = 950;
    const SHADOW_BASE = 208;    // groß gerendert und verkleinert -> das S bleibt beim Wachsen scharf
    const WARM_FRAMES = 6;      // Frames, die die Hytale-Seite vor der Animation unsichtbar gerendert wird
    const WARM_MAX_MS = 450;    // Obergrenze, falls der Rechner Frames auslässt

    const prefersReduced = () => !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

    const S = { noWarmUntil: 0, page: "main", busy: false, animating: false, anims: [], anchor: null, enterTimer: null, transitionId: 0, warmSince: 0, warmTimer: null, resumeMain: false, resumeTimer: null };
    let el = null;

    const CSS = `
    #edgePlaceholder{position:fixed;inset:0;z-index:900;display:none;align-items:center;justify-content:center;background:transparent;overflow:hidden;user-select:none}
    #edgePlaceholder.open{display:flex}
    /* Vorwärmen: Seite ist schon "da" (Layer, Raster, Bilder, Blur), aber praktisch unsichtbar.
       So muss während der Logo-Animation nichts mehr neu aufgebaut werden -> kein Hintergrund-Flackern. */
    #edgePlaceholder.ep-warm{display:flex;opacity:.001;pointer-events:none}
    #edgePlaceholder .hy-bg{contain:strict;transform:translateZ(0)}
    #edgePlaceholder #hytaleMount{position:absolute;inset:0;overflow:hidden;z-index:1;background:var(--bg,#07070f)}
    #edgePlaceholder .ep-bg{position:absolute;inset:0;pointer-events:none;z-index:0;
        background:radial-gradient(ellipse 60% 50% at 50% 42%,rgb(var(--accent-rgb)/.17),transparent 70%),
                   radial-gradient(ellipse 40% 35% at 85% 90%,rgb(var(--accent3-rgb)/.09),transparent 70%),
                   linear-gradient(rgb(var(--accent-rgb)/.045) 1px,transparent 1px) 0 0/56px 56px,
                   linear-gradient(90deg,rgb(var(--accent-rgb)/.045) 1px,transparent 1px) 0 0/56px 56px}
    #edgePlaceholder.ep-closing .close-btn{opacity:0;transition:opacity .25s ease}
    #edgePlaceholder.ep-morph .hy-logo{opacity:0 !important;animation:none !important}
    #edgePlaceholder.ep-morph .hy-bg::before,#edgePlaceholder.ep-morph .hy-spark,#edgePlaceholder.ep-morph .hy-fill::after{animation-play-state:paused !important}
    /* Kopfleiste steht auf beiden Seiten an derselben Stelle: nur ihr Inhalt kommt neu, die Leiste selbst bewegt sich nicht */
    #edgePlaceholder.ep-enter .hy-tile{animation:epTile .5s cubic-bezier(.16,1,.3,1) .62s both}
    #edgePlaceholder.ep-enter :is(.hy-nav,.hy-acc){animation:epFade .5s ease-out .42s both}
    #edgePlaceholder.ep-enter #hyHeroInfo,#edgePlaceholder.ep-enter .hy-login{animation:epUp .7s cubic-bezier(.16,1,.3,1) .78s both}
    #edgePlaceholder.ep-enter .hy-dock{animation:epUp .7s cubic-bezier(.16,1,.3,1) .86s both!important}
    @keyframes epFade{from{opacity:0}to{opacity:1}}
    @keyframes epTile{from{opacity:0;transform:scale(.8)}to{opacity:1;transform:none}}
    #edgePlaceholder .hy-content-change>*{animation:epContentUpdate .42s cubic-bezier(.16,1,.3,1) both}
    @keyframes epUp{from{opacity:0;transform:translateY(18px)}to{opacity:1;transform:none}}
    @keyframes epContentUpdate{from{opacity:0;transform:translateY(9px) scale(.99);filter:blur(3px)}to{opacity:1;transform:translateY(0) scale(1);filter:blur(0)}}

    #edgeMorph{position:fixed;inset:0;z-index:2000;pointer-events:auto;overflow:hidden;cursor:progress}
    #edgeMorph .em-glow{position:absolute;border-radius:50%;pointer-events:none;will-change:transform,opacity;
        background:radial-gradient(closest-side,rgb(190 214 255/.34),rgb(var(--accent-rgb)/.16) 38%,rgb(var(--accent-rgb)/.05) 68%,transparent)}
    #edgeMorph .em-layer{position:absolute;left:0;top:0;transform-origin:0 0;pointer-events:none;will-change:transform,opacity,filter}
    #edgeMorph .em-sh{width:${SHADOW_BASE}px;height:${SHADOW_BASE}px}
    /* Farbe, Rundung und Schrift kommen in dressTile() vom echten Logo */
    #edgeMorph .em-sh>div{width:100%;height:100%;display:grid;place-items:center;line-height:1}
    #edgeMorph .em-hy img{display:block;width:100%;height:100%;object-fit:contain}
    /* Ein Lichtstreifen läuft einmal über das Logo, genau in dessen Umriss */
    #edgeMorph .em-shine{position:absolute;inset:0;overflow:hidden;-webkit-mask:var(--em-logo) center/contain no-repeat;mask:var(--em-logo) center/contain no-repeat}
    #edgeMorph .em-shine i{position:absolute;top:-10%;bottom:-10%;left:0;width:55%;transform:translateX(-120%);will-change:transform;
        background:linear-gradient(100deg,transparent 24%,rgb(255 255 255/.12) 38%,rgb(255 255 255/.3) 50%,rgb(255 255 255/.12) 62%,transparent 76%)}
    `;

    function build() {
        const style = document.createElement("style");
        style.id = "edgeNavStyle";
        style.textContent = CSS;
        document.head.appendChild(style);

        const ph = document.createElement("div");
        ph.id = "edgePlaceholder";
        ph.setAttribute("aria-hidden", "true");
        ph.innerHTML = `
            <div id="hytaleMount"><div class="ep-bg"></div></div>
            <div class="close-btn" id="edgePhClose" role="button" tabindex="0" aria-label="Fenster schließen">✕</div>`;
        document.body.appendChild(ph);
        ph.querySelector("#edgePhClose").addEventListener("click", () => window.close());
        el = { ph, mount: ph.querySelector("#hytaleMount") };
    }

    function rectOf(node) {
        const r = node.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    }
    const lerp = (a, b, t) => a + (b - a) * t;

    function notifyBusy() {
        try { window.dispatchEvent(new CustomEvent("edgenav:state", { detail: { suspendEffects: (S.animating || S.page === "placeholder") && !S.resumeMain } })); } catch (_) {}
    }
    function setPageOpen(open) {
        el.ph.classList.toggle("open", open);
        el.ph.setAttribute("aria-hidden", open ? "false" : "true");
        const targets = [document.getElementById("sidebar"), document.querySelector(".main"), document.getElementById("gearBtn")];
        targets.forEach(t => { if (t) { if (open) t.setAttribute("inert", ""); else t.removeAttribute("inert"); } });
        S.page = open ? "placeholder" : "main";
        notifyBusy();
    }

    function cancelAnims() {
        S.anims.forEach(a => { try { a.cancel(); } catch (_) {} });
        S.anims = [];
    }

    function scheduleEnterCleanup() {
        if (S.enterTimer) clearTimeout(S.enterTimer);
        S.enterTimer = setTimeout(() => {
            el.ph.classList.remove("ep-enter");
            S.enterTimer = null;
        }, 1700);
    }

    function clearEnterAnimation() {
        if (S.enterTimer) clearTimeout(S.enterTimer);
        S.enterTimer = null;
        if (el) el.ph.classList.remove("ep-enter");
    }

    function nextFrames(n) {
        return new Promise(resolve => {
            const step = () => { if (--n <= 0) resolve(); else requestAnimationFrame(step); };
            requestAnimationFrame(step);
        });
    }

    function clearWarm() {
        if (S.warmTimer) clearTimeout(S.warmTimer);
        S.warmTimer = null;
        S.warmSince = 0;
        if (el) el.ph.classList.remove("ep-warm");
    }

    // Rendert die Hytale-Seite unsichtbar vor, bevor die Animation startet.
    function prewarm() {
        if (!el || S.busy || S.page !== "main" || S.warmSince || prefersReduced() || performance.now() < S.noWarmUntil) return;
        el.ph.classList.add("ep-warm");
        S.warmSince = performance.now();
        // Wurde nicht geöffnet (Maus nur drübergefahren), wieder abbauen.
        S.warmTimer = setTimeout(() => { if (!S.busy && S.page === "main") clearWarm(); }, 3000);
    }

    async function warmUp() {
        const alreadyWarm = S.warmSince && performance.now() - S.warmSince > 150;
        if (S.warmTimer) { clearTimeout(S.warmTimer); S.warmTimer = null; }
        if (!S.warmSince) { el.ph.classList.add("ep-warm"); S.warmSince = performance.now(); }
        const logo = el.ph.querySelector(".hy-logo");
        const tasks = [nextFrames(alreadyWarm ? 1 : WARM_FRAMES)];
        if (logo && typeof logo.decode === "function") tasks.push(logo.decode().catch(() => {}));
        await Promise.race([Promise.all(tasks), new Promise(r => setTimeout(r, WARM_MAX_MS))]);
    }

    function cleanupMorph() {
        clearWarm();
        cancelAnims();
        const m = document.getElementById("edgeMorph");
        if (m) m.remove();
        el.ph.classList.remove("ep-morph", "ep-closing");
        if (el.mount) el.mount.style.removeProperty("opacity");
        if (S.resumeTimer) { clearTimeout(S.resumeTimer); S.resumeTimer = null; }
        S.resumeMain = false;
        if (S.anchor) { S.anchor.style.visibility = ""; S.anchor = null; }
        S.busy = false;
        S.animating = false;
        S.noWarmUntil = performance.now() + 1200; // direkt nach dem Wechsel kein Vorwärmen (sonst Geisterbild)
        notifyBusy();
    }

    // Das fliegende S sieht genau aus wie das Logo, auf dem es landet bzw. startet (Verlauf, Rundung, Schrift).
    function dressTile(tile, anchor) {
        const own = getComputedStyle(anchor), before = getComputedStyle(anchor, "::before");
        const letter = getComputedStyle(anchor.querySelector("span") || anchor);
        const filled = own.backgroundImage !== "none" || !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(own.backgroundColor);
        const src = filled ? own : before;
        const k = SHADOW_BASE / (anchor.offsetWidth || SHADOW_BASE);
        const set = (name, value) => tile.style.setProperty(name, value, "important");
        set("background-color", src.backgroundColor);
        set("background-image", src.backgroundImage);
        set("border-radius", (parseFloat(own.borderTopLeftRadius) || parseFloat(src.borderTopLeftRadius) || 0) * k + "px");
        set("font-family", letter.fontFamily);
        set("font-weight", letter.fontWeight);
        set("font-size", parseFloat(letter.fontSize) * k + "px");
        set("letter-spacing", (parseFloat(letter.letterSpacing) || 0) * k + "px");
        set("color", letter.color);
    }

    // Weiche Bewegungskurven; aus ihnen werden feste Zwischenbilder berechnet, die die GPU ohne JavaScript abspielt.
    const clamp01 = t => Math.min(1, Math.max(0, t));
    const span = (t, from, to) => clamp01((t - from) / (to - from));
    const glide = t => t < .5 ? 8 * t * t * t * t : 1 - Math.pow(-2 * t + 2, 4) / 2;
    const settle = t => t >= 1 ? 1 : 1 - Math.pow(2, -9 * t) * (1 - t);
    const soft = t => t * t * (3 - 2 * t);
    const film = (node, duration, frame) => {
        const n = 60, frames = [];
        for (let i = 0; i <= n; i++) frames.push(frame(i / n));
        return node.animate(frames, { duration, easing: "linear", fill: "both" });
    };

    function runMorph(opening, A, Hr, logo) {
        const dur = opening ? OPEN_MS : CLOSE_MS;
        const src = logo.currentSrc || logo.src;
        const m = document.createElement("div");
        m.id = "edgeMorph";
        m.innerHTML = `
            <div class="em-glow"></div>
            <div class="em-layer em-sh"><div>S</div></div>
            <div class="em-layer em-hy"><img alt="" draggable="false"><div class="em-shine"><i></i></div></div>`;
        const glow = m.querySelector(".em-glow"), sh = m.querySelector(".em-sh"), hy = m.querySelector(".em-hy"), img = hy.querySelector("img");
        // Vor der ersten Zeichnung unsichtbar, sonst blitzt das Logo für ein Bild auf
        glow.style.opacity = "0";
        if (opening) hy.style.opacity = "0"; else sh.style.opacity = "0";
        img.src = src;
        img.style.filter = getComputedStyle(logo).filter; // gleicher Schatten wie das echte Logo -> kein Sprung beim Tausch
        hy.style.setProperty("--em-logo", `url("${src}")`);
        hy.style.width = Hr.w + "px";
        hy.style.height = Hr.h + "px";
        const G = Math.max(Hr.w, Hr.h) * 2.3;
        Object.assign(glow.style, { width: G + "px", height: G + "px", left: (Hr.cx - G / 2) + "px", top: (Hr.cy - G / 2) + "px" });
        document.body.appendChild(m);
        if (S.anchor) dressTile(m.querySelector(".em-sh>div"), S.anchor);

        const big = Math.min(Hr.h * .72, 190);
        // Leicht gebogene Bahn: seitlich etwas früher unterwegs als nach unten
        const tile = (t, blur, opacity, grow = 1) => {
            const x = lerp(A.cx, Hr.cx, 1 - Math.pow(1 - t, 1.25)), y = lerp(A.cy, Hr.cy, Math.pow(t, 1.25)), size = lerp(A.w, big, t) * grow;
            return { transform: `translate3d(${x - size / 2}px,${y - size / 2}px,0) scale(${size / SHADOW_BASE})`, filter: `blur(${blur}px)`, opacity };
        };
        const title = (k, blur, opacity) => ({ transform: `translate3d(${Hr.x + Hr.w * (1 - k) / 2}px,${Hr.y + Hr.h * (1 - k) / 2}px,0) scale(${k})`, filter: `blur(${blur}px)`, opacity });
        const page = document.querySelector(".main > .content");
        // Menü und Konto getrennt überblenden, sonst liegen kurz zwei Beschriftungen übereinander
        const labels = [...document.querySelectorAll("#sidebar .side-btn, .topbar-account-group")];
        const list = [];
        const add = (node, duration, frame) => { if (node) { try { list.push(film(node, duration, frame)); } catch (_) {} } };

        if (opening) {
            add(page, dur, t => { const k = soft(span(t, 0, .3)); return { opacity: 1 - k, transform: `scale(${1 - .035 * k})` }; });
            labels.forEach(n => add(n, dur, t => ({ opacity: 1 - soft(span(t, 0, .24)) })));
            add(el.mount, dur, t => ({ opacity: soft(span(t, .1, .46)) }));
            add(sh, dur, t => { const out = soft(span(t, .43, .6)); return tile(glide(span(t, 0, .56)), 22 * out, 1 - out, 1 + .25 * out); });
            add(glow, dur, t => ({ opacity: soft(span(t, .22, .52)) * (1 - soft(span(t, .56, 1))), transform: `scale(${.45 + .55 * settle(span(t, .22, .9))})` }));
            add(hy, dur, t => title(.84 + .16 * settle(span(t, .44, 1)), 16 * (1 - soft(span(t, .44, .72))), soft(span(t, .44, .64))));
            add(hy.querySelector("i"), dur, t => ({ transform: `translateX(${-120 + 310 * soft(span(t, .64, .98))}%)` }));
        } else {
            add(hy, dur, t => { const k = soft(span(t, 0, .3)); return title(1 - .1 * k, 14 * k, 1 - k); });
            add(glow, dur, t => ({ opacity: .8 * soft(span(t, 0, .2)) * (1 - soft(span(t, .22, .6))), transform: `scale(${1 - .5 * soft(span(t, .1, .6))})` }));
            add(sh, dur, t => { const k = soft(span(t, .1, .3)); return tile(1 - glide(span(t, .14, 1)), 16 * (1 - k), k); });
            add(el.mount, dur, t => ({ opacity: 1 - soft(span(t, .08, .44)) }));
            labels.forEach(n => add(n, dur, t => ({ opacity: soft(span(t, .42, .78)) })));
            // .main selbst nie transformieren: Kopfleiste, Konto und Schließen-Knopf würden mitwandern
            add(page, dur, t => { const k = settle(span(t, .42, 1)); return { opacity: soft(span(t, .42, .84)), transform: `scale(${.97 + .03 * k})` }; });
        }
        S.anims = list;
        return Promise.all(list.map(a => a.finished));
    }

    async function open(anchor, opts) {
        if (!el || S.busy || S.page !== "main" || !anchor) return false;
        S.busy = true;
        const transitionId = ++S.transitionId;
        S.anchor = anchor;
        try {
            if (opts && typeof opts.prepare === "function") {
                try { await Promise.race([opts.prepare(), new Promise(r => setTimeout(r, 1500))]); } catch (_) {}
            }
            if (transitionId !== S.transitionId) return false;
            const reduced = prefersReduced();
            const A = rectOf(anchor);
            if (reduced || !A.w || !el.mount) {
                setPageOpen(true);
                el.ph.classList.add("ep-enter");
                scheduleEnterCleanup();
                cleanupMorph();
                return true;
            }

            const logo = el.ph.querySelector(".hy-logo");
            if (!logo) {
                setPageOpen(true);
                el.ph.classList.add("ep-enter");
                scheduleEnterCleanup();
                cleanupMorph();
                return true;
            }
            await warmUp();
            if (transitionId !== S.transitionId) { clearWarm(); return false; }
            el.mount.style.opacity = "0";
            el.ph.classList.add("ep-morph");
            S.animating = true;
            setPageOpen(true);
            clearWarm();
            el.ph.classList.add("ep-enter");
            scheduleEnterCleanup();

            // The page is laid out but still transparent; measuring the logo after
            // display:flex is essential because display:none returns an empty rect.
            const Hr = rectOf(logo);
            if (!Hr.w || !Hr.h) {
                cleanupMorph();
                return false;
            }
            anchor.style.visibility = "hidden";

            await runMorph(true, A, Hr, logo);
            if (transitionId !== S.transitionId) return false;
            cleanupMorph();
            return true;
        } catch (_) {
            if (transitionId === S.transitionId) cleanupMorph();
            return false;
        }
    }

    async function close(anchor) {
        if (!el || S.busy || S.page !== "placeholder") return false;
        S.busy = true;
        const transitionId = ++S.transitionId;
        S.anchor = anchor || null;
        try {
            const reduced = prefersReduced();
            const A = anchor ? rectOf(anchor) : null;
            if (reduced || !A || !A.w || !el.mount) {
                setPageOpen(false);
                cleanupMorph();
                return true;
            }
            const logo = el.ph.querySelector(".hy-logo");
            if (!logo) {
                setPageOpen(false);
                cleanupMorph();
                return true;
            }
            const Hr = rectOf(logo);
            clearEnterAnimation();
            el.ph.classList.add("ep-closing");
            el.ph.classList.add("ep-morph");
            S.animating = true;
            // Hintergrund-Effekte der Shadow-Seite früh wieder starten, damit am Ende kein Ruckler entsteht
            S.resumeTimer = setTimeout(() => { if (transitionId === S.transitionId) { S.resumeMain = true; notifyBusy(); } }, CLOSE_MS * 0.3);
            ["sidebar", "gearBtn"].forEach(id => { const t = document.getElementById(id); if (t) t.removeAttribute("inert"); });
            const mainEl = document.querySelector(".main"); if (mainEl) mainEl.removeAttribute("inert");
            anchor.style.visibility = "hidden";

            await runMorph(false, A, Hr, logo);
            if (transitionId !== S.transitionId) return false;
            setPageOpen(false);
            // Echtes Logo liegt schon deckungsgleich darunter; das fliegende blendet nur noch aus
            anchor.style.visibility = "";
            const layer = document.getElementById("edgeMorph");
            if (layer) {
                layer.style.pointerEvents = "none";
                try { await layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: "linear", fill: "forwards" }).finished; } catch (_) {}
                if (transitionId !== S.transitionId) return false;
            }
            cleanupMorph();
            return true;
        } catch (_) {
            if (transitionId === S.transitionId) {
                setPageOpen(false);
                cleanupMorph();
            }
            return false;
        }
    }

    function reset() {
        if (!el) return;
        ++S.transitionId;
        clearEnterAnimation();
        cleanupMorph();
        if (S.page === "placeholder") setPageOpen(false);
    }

    function init() {
        if (el) return;
        build();
    }

    window.EdgeNav = {
        init, reset, open, close, prewarm,
        get page() { return S.page; },
        get busy() { return S.busy; },
        get animating() { return S.animating; }
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
