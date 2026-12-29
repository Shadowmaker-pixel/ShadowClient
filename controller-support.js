/* Shadow Client controller support
 * Standard Gamepad API mapping (Xbox / generic XInput-style controllers):
 * D-pad / left stick = navigate, A = confirm, B = back, LB/RB = previous/next focus.
 * On the main screen, pressing RIGHT from the X close control reveals animated flames on the RIGHT edge; A opens page two.
 * Text fields and select menus use an in-launcher overlay so they remain usable without a keyboard.
 */
(function () {
    "use strict";
    if (window.ShadowController) return;

    const DEADZONE = 0.52;
    const REPEAT_START_MS = 260;
    const REPEAT_MS = 135;
    const state = {
        gamepadIndex: null,
        active: false,
        lastButtons: [],
        lastDirection: "",
        nextMoveAt: 0,
        edgePreview: false,
        focus: null,
        overlay: null,
        overlayKind: "",
        overlayTarget: null,
        overlayOriginal: "",
        shift: false,
        status: null,
        raf: 0,
        idleTimer: 0,
        pointerHidden: false
    };

    const STYLE = `
      /* Never override position here: focused controls can be fixed/absolute (gear/account).
         Doing so moves them into the normal flex layout and breaks the whole sidebar. */
      .sc-controller-focus{outline:2px solid var(--accent)!important;outline-offset:3px!important;box-shadow:0 0 0 4px rgb(var(--accent-rgb) / .20),0 0 24px rgb(var(--accent-rgb) / .24)!important;z-index:1501!important}
      html.sc-controller-mouse-hidden,html.sc-controller-mouse-hidden *{cursor:none!important}
      .sc-controller-focus:focus{outline:2px solid var(--accent)!important}
      .skin-entry-del.sc-controller-focus{opacity:1!important}
      #scControllerOverlay{position:fixed;inset:0;z-index:2147482000;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(3,3,10,.78);backdrop-filter:blur(9px)}
      #scControllerOverlay .scc-panel{width:min(920px,96vw);max-height:90vh;overflow:auto;border:1px solid var(--border-accent);border-radius:20px;background:linear-gradient(145deg,rgb(var(--panel-rgb) / .98),rgba(13,12,27,.99));padding:22px;box-shadow:0 24px 90px rgba(0,0,0,.64),0 0 50px rgb(var(--accent-rgb) / .11)}
      #scControllerOverlay .scc-title{font:800 20px 'Rajdhani',sans-serif;letter-spacing:2px;color:white;margin:0 0 6px;text-transform:uppercase}
      #scControllerOverlay .scc-sub{font:500 12px 'Exo 2',sans-serif;color:var(--text-mid);margin:0 0 16px;line-height:1.5;overflow-wrap:anywhere}
      #scControllerOverlay .scc-output{min-height:44px;border:1px solid var(--border-accent);border-radius:11px;padding:11px 13px;background:rgba(0,0,0,.32);color:white;font:600 15px 'Exo 2',sans-serif;margin-bottom:14px;overflow-wrap:anywhere;user-select:text}
      #scControllerOverlay .scc-grid{display:grid;grid-template-columns:repeat(10,minmax(0,1fr));gap:7px}
      #scControllerOverlay .scc-key{min-height:39px;border:1px solid var(--border);border-radius:9px;background:rgba(255,255,255,.045);color:#f4f4fb;font:700 13px 'Rajdhani',sans-serif;cursor:pointer;transition:background .12s,border-color .12s,transform .12s;overflow:hidden;text-overflow:ellipsis}
      #scControllerOverlay .scc-key:hover{background:rgb(var(--accent-rgb)/.14);border-color:var(--border-accent)}
      #scControllerOverlay .scc-key.action{background:rgb(var(--accent-rgb)/.10);border-color:rgb(var(--accent-rgb)/.25)}
      #scControllerOverlay .scc-key.primary{background:linear-gradient(135deg,var(--accent),var(--accent2));border-color:transparent;color:white}
      #scControllerOverlay .scc-key.wide{grid-column:span 2}
      #scControllerOverlay .scc-key.space{grid-column:span 4}
      #scControllerOverlay .scc-options{display:flex;flex-direction:column;gap:7px;max-height:58vh;overflow:auto;padding:2px}
      #scControllerOverlay .scc-option{min-height:42px;text-align:left;padding:10px 13px}
      #scControllerOverlay .scc-footer{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:14px;color:var(--text-mid);font:600 11px 'Rajdhani',sans-serif;letter-spacing:.5px}
      @media(max-width:650px){#scControllerOverlay .scc-panel{padding:14px}#scControllerOverlay .scc-grid{grid-template-columns:repeat(7,minmax(0,1fr));gap:5px}#scControllerOverlay .scc-key{min-height:36px}}
      @media(prefers-reduced-motion:reduce){#scControllerOverlay .scc-key{transition:none}}
    `;

    function addStyle() {
        if (document.getElementById("scControllerStyle")) return;
        const style = document.createElement("style");
        style.id = "scControllerStyle";
        style.textContent = STYLE;
        document.head.appendChild(style);
    }

    function rectVisible(el) {
        if (!el || !el.isConnected || el === document.body || el === document.documentElement) return false;
        if (el.closest("#scControllerOverlay") && state.overlay !== el.closest("#scControllerOverlay")) return false;
        if (el.closest("#edgeNavLayer, #edgeWoosh")) return false;
        if (el.closest("[inert], [aria-hidden='true']")) return false;
        if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
        const cs = getComputedStyle(el);
        const isAction = el.matches("button, a[href], input, select, textarea, [role='button'], [role='tab'], [tabindex]:not([tabindex='-1']), [onclick]");
        if (cs.display === "none" || cs.visibility === "hidden" || (Number(cs.opacity) < 0.03 && !isAction) || cs.pointerEvents === "none") return false;
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1 && r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
    }

    function getScope() {
        if (state.overlay && state.overlay.isConnected) return state.overlay;
        const overlays = Array.from(document.querySelectorAll(".sc-modal-overlay, .theme-wizard-overlay, .lc-overlay, [role='dialog'][aria-modal='true']"))
            .filter(rectVisible)
            .map((el, i) => ({ el, i, z: parseInt(getComputedStyle(el).zIndex, 10) || 0 }));
        if (overlays.length) {
            overlays.sort((a, b) => a.z - b.z || a.i - b.i);
            return overlays[overlays.length - 1].el;
        }
        return document.body;
    }

    function collectTargets() {
        const scope = getScope();
        const selectors = "button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [role='button'], [role='tab'], [tabindex]:not([tabindex='-1']), [onclick]";
        const found = new Set();
        scope.querySelectorAll(selectors).forEach(el => { if (rectVisible(el)) found.add(el); });

        // Many Shadow Client screens use clickable cards/divs with delegated click listeners.
        // Include top-level pointer targets without making every child span a separate stop.
        scope.querySelectorAll("*").forEach(el => {
            if (found.has(el) || !rectVisible(el)) return;
            const tag = el.tagName;
            if (["HTML", "BODY", "SCRIPT", "STYLE", "SVG", "PATH", "CANVAS", "IMG", "SPAN", "OPTION"].includes(tag)) return;
            const cs = getComputedStyle(el);
            if (cs.cursor !== "pointer") return;
            let ancestor = el.parentElement, nested = false;
            while (ancestor && ancestor !== scope) {
                if (found.has(ancestor) || ["BUTTON", "A", "INPUT", "SELECT", "TEXTAREA"].includes(ancestor.tagName)) { nested = true; break; }
                ancestor = ancestor.parentElement;
            }
            if (nested) return;
            if (!el.hasAttribute("tabindex")) el.tabIndex = 0;
            found.add(el);
        });
        return Array.from(found).sort((a, b) => {
            if (a === b) return 0;
            const pos = a.compareDocumentPosition(b);
            return pos & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
        });
    }

    function setFocus(el, scroll) {
        if (!el || !rectVisible(el)) return;
        if (state.focus && state.focus !== el) state.focus.classList.remove("sc-controller-focus");
        state.focus = el;
        el.classList.add("sc-controller-focus");
        try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
        if (scroll !== false) {
            try { el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" }); } catch (_) {}
        }
    }

    function clearFocus() {
        if (state.focus) state.focus.classList.remove("sc-controller-focus");
        state.focus = null;
    }

    function ensureFocus() {
        const targets = collectTargets();
        if (state.focus && targets.includes(state.focus)) return targets;
        const current = document.activeElement;
        const candidate = current && targets.includes(current) ? current : targets[0];
        if (candidate) setFocus(candidate, false);
        return targets;
    }

    function moveFocus(direction) {
        const targets = ensureFocus();
        const current = state.focus;
        if (!targets.length) return;
        if (!current) { setFocus(targets[0]); return; }
        if (current.matches('input[type="range"]') && (direction === "left" || direction === "right")) {
            adjustRange(current, direction === "right" ? 1 : -1);
            return true;
        }
        if (current.matches("#themeSpectrum") && window.ShadowController) {
            current.dispatchEvent(new KeyboardEvent("keydown", { key: direction === "left" ? "ArrowLeft" : direction === "right" ? "ArrowRight" : direction === "up" ? "ArrowUp" : "ArrowDown", bubbles: true }));
            return true;
        }
        const a = current.getBoundingClientRect();
        const ax = a.left + a.width / 2, ay = a.top + a.height / 2;
        let best = null, bestScore = Infinity;
        for (const candidate of targets) {
            if (candidate === current) continue;
            const r = candidate.getBoundingClientRect();
            const dx = r.left + r.width / 2 - ax, dy = r.top + r.height / 2 - ay;
            let primary, cross;
            if (direction === "left") { if (dx >= -8) continue; primary = -dx; cross = Math.abs(dy); }
            else if (direction === "right") { if (dx <= 8) continue; primary = dx; cross = Math.abs(dy); }
            else if (direction === "up") { if (dy >= -8) continue; primary = -dy; cross = Math.abs(dx); }
            else { if (dy <= 8) continue; primary = dy; cross = Math.abs(dx); }
            const score = primary + cross * 1.55 + (cross > primary * 2.5 ? cross * 0.35 : 0);
            if (score < bestScore) { bestScore = score; best = candidate; }
        }
        if (!best) {
            const idx = targets.indexOf(current);
            const delta = direction === "left" || direction === "up" ? -1 : 1;
            best = targets[(idx + delta + targets.length) % targets.length];
        }
        setFocus(best);
        return true;
    }

    function cycleFocus(delta) {
        const targets = ensureFocus();
        if (!targets.length) return;
        const idx = Math.max(0, targets.indexOf(state.focus));
        setFocus(targets[(idx + delta + targets.length) % targets.length]);
    }

    function emitEdit(el) {
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
    }

    function adjustRange(el, direction) {
        const min = Number.isFinite(parseFloat(el.min)) ? parseFloat(el.min) : 0;
        const max = Number.isFinite(parseFloat(el.max)) ? parseFloat(el.max) : 100;
        let step = parseFloat(el.step);
        if (!Number.isFinite(step) || step <= 0 || el.step === "any") step = Math.max((max - min) / 100, 0.01);
        const next = Math.max(min, Math.min(max, Number(el.value || min) + step * direction));
        el.value = String(next);
        emitEdit(el);
    }

    function buildOverlay(title, subtitle) {
        closeOverlay(false);
        const overlay = document.createElement("div");
        overlay.id = "scControllerOverlay";
        overlay.setAttribute("role", "dialog");
        overlay.setAttribute("aria-modal", "true");
        const panel = document.createElement("section");
        panel.className = "scc-panel";
        const h = document.createElement("h2"); h.className = "scc-title"; h.textContent = title;
        const p = document.createElement("p"); p.className = "scc-sub"; p.textContent = subtitle;
        panel.append(h, p);
        overlay.appendChild(panel);
        document.body.appendChild(overlay);
        state.overlay = overlay;
        state.overlayTarget = state.focus;
        state.overlayKind = "";
        clearFocus();
        return { overlay, panel };
    }

    function closeOverlay(restore) {
        if (!state.overlay) return;
        if (state.overlayKind === "keyboard" && state.overlayTarget && state.overlayTarget.isConnected) {
            const target = state.overlayTarget;
            if (!restore) {
                target.value = state.overlayOriginal;
                emitEdit(target);
            } else {
                target.dispatchEvent(new Event("change", { bubbles: true }));
            }
        }
        state.overlay.remove();
        state.overlay = null;
        state.overlayKind = "";
        const target = state.overlayTarget;
        state.overlayTarget = null;
        if (target && target.isConnected && rectVisible(target)) setFocus(target, false);
    }

    function insertIntoInput(target, text) {
        const current = String(target.value || "");
        const maxLength = Number(target.maxLength);
        let start = current.length, end = current.length;
        try { if (typeof target.selectionStart === "number") { start = target.selectionStart; end = target.selectionEnd; } } catch (_) {}
        let result = current;
        if (text === "BACKSPACE") {
            if (start === end && start > 0) start -= 1;
            result = current.slice(0, start) + current.slice(end);
        } else if (text === "CLEAR") {
            result = "";
        } else if (text === "SPACE") {
            result = current.slice(0, start) + " " + current.slice(end);
        } else {
            result = current.slice(0, start) + text + current.slice(end);
        }
        if (Number.isFinite(maxLength) && maxLength >= 0 && result.length > maxLength) result = result.slice(0, maxLength);
        target.value = result;
        try { const pos = Math.min(result.length, start + (text === "SPACE" ? 1 : text.length)); target.setSelectionRange(pos, pos); } catch (_) {}
        target.dispatchEvent(new Event("input", { bubbles: true }));
        const output = state.overlay && state.overlay.querySelector(".scc-output");
        if (output) output.textContent = target.type === "password" ? "•".repeat(result.length) : (result || target.placeholder || " ");
    }

    function openKeyboard(target) {
        const built = buildOverlay("Controller-Tastatur", "D-Pad oder linken Stick zum Navigieren · A eingeben · B abbrechen. Änderungen werden erst mit Fertig übernommen.");
        state.overlayKind = "keyboard";
        state.overlayTarget = target;
        state.overlayOriginal = String(target.value || "");
        state.shift = false;
        target.focus({ preventScroll: true });
        const output = document.createElement("div"); output.className = "scc-output";
        output.textContent = target.type === "password" ? "•".repeat(String(target.value || "").length) : (target.value || target.placeholder || " ");
        const grid = document.createElement("div"); grid.className = "scc-grid";
        const footer = document.createElement("div"); footer.className = "scc-footer";
        footer.textContent = "A = Taste · B = Abbrechen";
        const keys = "abcdefghijklmnopqrstuvwxyzäöüß0123456789-_.:/@!?+#,()'\"".split("");
        const addKey = (label, key, cls, span) => {
            const b = document.createElement("button");
            b.type = "button"; b.className = "scc-key" + (cls ? " " + cls : ""); b.dataset.key = key; b.textContent = label;
            if (span) b.style.gridColumn = "span " + span;
            grid.appendChild(b);
        };
        keys.forEach(ch => addKey(ch, ch, "", 1));
        addKey("Shift", "SHIFT", "action", 2);
        addKey("Leertaste", "SPACE", "action space", 4);
        addKey("⌫", "BACKSPACE", "action", 1);
        addKey("Alles löschen", "CLEAR", "action wide", 2);
        addKey("Abbrechen", "CANCEL", "action wide", 2);
        addKey("Fertig", "DONE", "primary wide", 2);
        built.panel.append(output, grid, footer);
        grid.addEventListener("click", e => {
            const button = e.target.closest("button[data-key]");
            if (!button) return;
            const key = button.dataset.key;
            if (key === "SHIFT") { state.shift = !state.shift; grid.querySelectorAll("button[data-key]").forEach(b => { const k = b.dataset.key; if (k.length === 1 && /^[a-zäöüß]$/.test(k)) b.textContent = state.shift ? k.toUpperCase() : k; }); return; }
            if (key === "CANCEL") { closeOverlay(false); return; }
            if (key === "DONE") { closeOverlay(true); return; }
            const inputText = state.shift && key.length === 1 && /^[a-zäöüß]$/.test(key) ? key.toUpperCase() : key;
            insertIntoInput(target, inputText);
        });
        const first = grid.querySelector("button"); if (first) setFocus(first, false);
    }

    function openChoices(target) {
        const built = buildOverlay("Auswählen", "Mit D-Pad oder linkem Stick navigieren · A übernehmen · B schließen.");
        state.overlayKind = "choices";
        state.overlayTarget = target;
        const list = document.createElement("div"); list.className = "scc-options";
        Array.from(target.options || []).forEach((option, index) => {
            if (option.disabled) return;
            const button = document.createElement("button");
            button.type = "button";
            button.className = "scc-key scc-option" + (index === target.selectedIndex ? " action" : "");
            button.dataset.index = String(index);
            button.textContent = (index === target.selectedIndex ? "✓  " : "") + option.textContent.trim();
            list.appendChild(button);
        });
        built.panel.appendChild(list);
        list.addEventListener("click", e => {
            const button = e.target.closest("button[data-index]");
            if (!button) return;
            target.selectedIndex = Number(button.dataset.index);
            emitEdit(target);
            closeOverlay(true);
        });
        const first = list.querySelector("button.action") || list.querySelector("button");
        if (first) setFocus(first, false);
    }

    function openColorPicker(target) {
        const built = buildOverlay("Farbpalette", "D-Pad oder linker Stick navigieren · A übernimmt die Farbe · B schließen.");
        state.overlayKind = "colors";
        state.overlayTarget = target;
        const grid = document.createElement("div");
        grid.className = "scc-grid";
        const colors = new Set([String(target.value || "#a78bfa").toLowerCase()]);
        for (let hue = 0; hue < 360; hue += 15) {
            for (const lightness of [34, 52, 70]) {
                const l = lightness / 100;
                const saturation = 0.9;
                const c = (1 - Math.abs(2 * l - 1)) * saturation;
                const x = c * (1 - Math.abs((hue / 60) % 2 - 1));
                const m = l - c / 2;
                let rgb;
                if (hue < 60) rgb = [c, x, 0];
                else if (hue < 120) rgb = [x, c, 0];
                else if (hue < 180) rgb = [0, c, x];
                else if (hue < 240) rgb = [0, x, c];
                else if (hue < 300) rgb = [x, 0, c];
                else rgb = [c, 0, x];
                colors.add("#" + rgb.map(v => Math.round((v + m) * 255).toString(16).padStart(2, "0")).join(""));
            }
        }
        for (const color of colors) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "scc-key";
            button.dataset.color = color;
            button.title = color;
            button.setAttribute("aria-label", color);
            button.style.background = color;
            button.style.color = "#fff";
            button.style.textShadow = "0 1px 3px rgba(0,0,0,.9)";
            button.textContent = color === String(target.value || "").toLowerCase() ? "✓" : "";
            grid.appendChild(button);
        }
        built.panel.appendChild(grid);
        grid.addEventListener("click", e => {
            const button = e.target.closest("button[data-color]");
            if (!button) return;
            target.value = button.dataset.color;
            emitEdit(target);
            closeOverlay(true);
        });
        const selected = grid.querySelector('button[aria-label="' + CSS.escape(String(target.value || "").toLowerCase()) + '"]') || grid.querySelector("button");
        if (selected) setFocus(selected, false);
    }

    function isTextEntry(el) {
        if (!el) return false;
        if (el.tagName === "TEXTAREA") return true;
        if (el.tagName !== "INPUT") return false;
        return !["button", "submit", "reset", "checkbox", "radio", "range", "color", "file", "image", "hidden"].includes(String(el.type || "text").toLowerCase());
    }

    function activateFocused() {
        const targets = ensureFocus();
        const el = state.focus;
        if (!el || !targets.includes(el)) return;
        if (state.overlay && state.overlayKind === "keyboard") {
            const key = el.dataset && el.dataset.key;
            if (key != null) el.click();
            return;
        }
        if (state.overlay && state.overlayKind === "choices") {
            if (el.dataset && el.dataset.index != null) el.click();
            return;
        }
        if (isTextEntry(el)) { openKeyboard(el); return; }
        if (el.tagName === "SELECT") { openChoices(el); return; }
        if (el.matches('input[type="color"]')) { openColorPicker(el); return; }
        if (el.matches('input[type="range"]')) return;
        try { el.click(); } catch (_) {}
    }

    function backAction() {
        if (state.overlay) {
            closeOverlay(false);
            return;
        }
        const scope = getScope();
        if (scope !== document.body) {
            const close = scope.querySelector(".sc-modal-close, .theme-wizard-close, [data-action='close'], [aria-label*='close' i]");
            if (close && rectVisible(close)) { close.click(); return; }
            const buttons = Array.from(scope.querySelectorAll("button")).filter(rectVisible);
            const cancel = buttons.find(b => /^(abbrechen|cancel|zurück|back|schließen|close|no|nein)$/i.test((b.innerText || b.textContent || "").trim()));
            if (cancel) { cancel.click(); return; }
            try { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); } catch (_) {}
            return;
        }
        // Hytale-Seite offen: B führt zurück zu Shadow Client.
        if (window.EdgeNav && window.EdgeNav.page === "placeholder") {
            const back = document.querySelector("#edgePlaceholder [data-hy='back']");
            if (back) back.click();
            return;
        }
        const activeScreen = document.querySelector(".screen.active");
        const home = document.getElementById("homeBtn");
        if (!activeScreen) return;
        // B must never activate the window's top-right close control.
        if (["menuScreen", "loginScreen", "loadingScreen"].includes(activeScreen.id)) return;
        if (home && rectVisible(home)) home.click();
    }

    function pressed(gp, index) {
        const b = gp.buttons && gp.buttons[index];
        return !!(b && (b.pressed || (typeof b.value === "number" && b.value > 0.72)));
    }
    function edgePress(gp, index) {
        const now = pressed(gp, index);
        const before = !!state.lastButtons[index];
        state.lastButtons[index] = now;
        return now && !before;
    }
    function axisDirection(gp) {
        const btn = i => pressed(gp, i);
        const x = Number(gp.axes && gp.axes[0]) || 0;
        const y = Number(gp.axes && gp.axes[1]) || 0;
        const left = btn(14) || x < -DEADZONE;
        const right = btn(15) || x > DEADZONE;
        const up = btn(12) || y < -DEADZONE;
        const down = btn(13) || y > DEADZONE;
        if (left && !right && !up && !down) return "left";
        if (right && !left && !up && !down) return "right";
        if (up && !down && !left && !right) return "up";
        if (down && !up && !left && !right) return "down";
        if (left || right || up || down) {
            const ax = Math.max(btn(14) || btn(15) ? 1 : 0, Math.abs(x));
            const ay = Math.max(btn(12) || btn(13) ? 1 : 0, Math.abs(y));
            if (ax >= ay) return left ? "left" : "right";
            return up ? "up" : "down";
        }
        return "";
    }

    function hidePointer() {
        if (state.pointerHidden) return;
        state.pointerHidden = true;
        document.documentElement.classList.add("sc-controller-mouse-hidden");
        clearFocus();
    }

    function showPointer() {
        if (!state.pointerHidden) return;
        state.pointerHidden = false;
        document.documentElement.classList.remove("sc-controller-mouse-hidden");
        clearFocus();
    }

    function onMouseActivity(event) {
        if (event && event.pointerType && event.pointerType !== "mouse") return;
        if (state.edgePreview) {
            state.edgePreview = false;
            if (window.EdgeNav && typeof window.EdgeNav.controllerEdgePreview === "function") window.EdgeNav.controllerEdgePreview(false);
        }
        showPointer();
    }

    function cancelEdgePreview() {
        if (!state.edgePreview) return;
        state.edgePreview = false;
        if (window.EdgeNav && typeof window.EdgeNav.controllerEdgePreview === "function") window.EdgeNav.controllerEdgePreview(false);
    }

    function activateEdgePreview() {
        if (!state.edgePreview || !window.EdgeNav || typeof window.EdgeNav.controllerEdgeActivate !== "function") return false;
        state.edgePreview = false;
        clearFocus();
        return window.EdgeNav.controllerEdgeActivate();
    }

    // Explicit controller-only virtual stop directly to the RIGHT of the top-right close (X) control.
    // Press RIGHT once from X to light the RIGHT edge; A confirms and opens page two.
    // No visible button is added.
    function shouldEnterFlameEdge(direction) {
        if (direction !== "right" || !state.active || state.overlay || state.edgePreview || !window.EdgeNav) return false;
        if (typeof window.EdgeNav.controllerEdgePreview !== "function" || window.EdgeNav.page !== "main") return false;
        const menu = document.getElementById("menuScreen");
        if (!menu || !menu.classList.contains("active")) return false;
        if (getScope() !== document.body) return false; // never hijack settings/dialog navigation
        return !!(state.focus && state.focus.matches(".main > .close-btn") && rectVisible(state.focus));
    }

    // Flammen-Navigation entfernt: der Hytale-Wechsel läuft jetzt über das Logo in der Seitenleiste.
    function enterFlameEdge() { /* no-op */ }

    function connectedGamepad() {
        if (!navigator.getGamepads) return null;
        const pads = navigator.getGamepads();
        if (!pads) return null;

        const current = state.gamepadIndex == null ? null : pads[state.gamepadIndex];
        if (current && current.connected) return current;
        for (let i = 0; i < pads.length; i++) {
            const candidate = pads[i];
            if (candidate && candidate.connected) return candidate;
        }
        return null;
    }

    function stopFrameLoop() {
        if (state.raf) cancelAnimationFrame(state.raf);
        state.raf = 0;
    }

    function scheduleFrameLoop() {
        if (state.raf || !document.hasFocus()) return;
        if (state.idleTimer) {
            clearTimeout(state.idleTimer);
            state.idleTimer = 0;
        }
        state.raf = requestAnimationFrame(frame);
    }

    // Ohne Controller reicht eine langsame Erkennung. Die 60-FPS-Abfrage startet
    // erst, sobald ein Gamepad verbunden ist.
    function scheduleIdlePoll() {
        if (state.idleTimer || state.raf || state.active || !document.hasFocus()) return;
        state.idleTimer = window.setTimeout(() => {
            state.idleTimer = 0;
            if (!document.hasFocus()) return;
            const gp = connectedGamepad();
            if (gp) {
                setConnected(gp);
                scheduleFrameLoop();
            } else {
                scheduleIdlePoll();
            }
        }, 500);
    }

    function setConnected(gp) {
        const changed = !state.active || state.gamepadIndex !== gp.index;
        state.active = true;
        state.gamepadIndex = gp.index;
        if (state.status && !state.status.classList.contains("on")) state.status.classList.add("on");
        if (changed) {
            if (window.EdgeNav && typeof window.EdgeNav.setControllerMode === "function") window.EdgeNav.setControllerMode(true);
            if (document.hasFocus()) {
                hidePointer();
                state.lastButtons = [];
                state.lastDirection = "";
                const targets = collectTargets();
                const active = document.activeElement;
                setFocus(targets.includes(active) ? active : targets[0], false);
            }
        }
        scheduleFrameLoop();
    }

    function setDisconnected() {
        stopFrameLoop();
        state.active = false;
        state.gamepadIndex = null;
        state.lastButtons = [];
        state.lastDirection = "";
        if (window.EdgeNav && typeof window.EdgeNav.setControllerMode === "function") window.EdgeNav.setControllerMode(false);
        cancelEdgePreview();
        state.status && state.status.classList.remove("on");
        showPointer();
        clearFocus();
        scheduleIdlePoll();
    }

    function frame(now) {
        state.raf = 0;
        if (!navigator.getGamepads) return;
        if (!document.hasFocus()) {
            state.status && state.status.classList.remove("on");
            return;
        }

        const gp = connectedGamepad();
        if (!gp) {
            if (state.active) setDisconnected();
            else scheduleIdlePoll();
            return;
        }
        if (!state.active || state.gamepadIndex !== gp.index) setConnected(gp);

        const direction = axisDirection(gp);
        if (direction || [0, 1, 4, 5, 6, 7].some(i => pressed(gp, i))) hidePointer();
        if (direction) {
            if (state.edgePreview && direction !== "right") {
                cancelEdgePreview();
                if (direction !== state.lastDirection) moveFocus(direction);
                state.nextMoveAt = now + REPEAT_START_MS;
            } else if (!state.edgePreview && direction !== state.lastDirection) {
                if (shouldEnterFlameEdge(direction)) {
                    enterFlameEdge();
                } else {
                    moveFocus(direction);
                }
                state.nextMoveAt = now + REPEAT_START_MS;
            } else if (!state.edgePreview && now >= state.nextMoveAt) {
                if (shouldEnterFlameEdge(direction)) {
                    enterFlameEdge();
                } else {
                    moveFocus(direction);
                }
                state.nextMoveAt = now + REPEAT_MS;
            }
            state.lastDirection = direction;
        } else {
            state.lastDirection = "";
            state.nextMoveAt = 0;
        }

        if (edgePress(gp, 0)) {                    // A / confirm
            if (state.edgePreview) activateEdgePreview();
            else activateFocused();
        }
        if (edgePress(gp, 1)) {                    // B / back
            if (state.edgePreview) cancelEdgePreview();
            else backAction();
        }
        if (edgePress(gp, 4)) cycleFocus(-1);       // LB / previous focus
        if (edgePress(gp, 5)) cycleFocus(1);        // RB / next focus

        scheduleFrameLoop();
    }

    // The hardware cursor is hidden while the controller is in use, but real mouse
    // input immediately restores it. Controller buttons hide it again on the next input.
    window.addEventListener("mousemove", onMouseActivity, { passive: true });
    window.addEventListener("pointermove", onMouseActivity, { passive: true });
    window.addEventListener("mousedown", onMouseActivity, { passive: true });
    window.addEventListener("wheel", onMouseActivity, { passive: true });

    window.addEventListener("gamepadconnected", e => {
        if (e.gamepad) setConnected(e.gamepad);
    });
    window.addEventListener("gamepaddisconnected", e => {
        if (state.gamepadIndex === e.gamepad.index) setDisconnected();
    });
    window.addEventListener("blur", () => {
        stopFrameLoop();
        state.status && state.status.classList.remove("on");
        showPointer();
    });
    window.addEventListener("focus", () => {
        if (state.active) {
            state.status && state.status.classList.add("on");
            scheduleFrameLoop();
        } else {
            scheduleIdlePoll();
        }
    });

    addStyle();
    scheduleIdlePoll();
    window.ShadowController = {
        get connected() { return state.active; },
        focusFirst() { const targets = collectTargets(); if (targets[0]) setFocus(targets[0]); }
    };
})();
