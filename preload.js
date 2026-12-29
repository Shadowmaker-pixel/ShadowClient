// Sichere Brücke zwischen UI (Renderer) und Hauptprozess.
// Der Renderer hat KEINEN Node.js-Zugriff; er darf nur die hier freigegebenen Kanäle benutzen.
const { contextBridge, ipcRenderer } = require("electron")

const INVOKE = new Set([
    "login", "logout", "get-accounts", "refresh-session", "remove-account", "check-system-requirements",
    "ensure-version-folders", "open-external", "app:set-ui-scale", "app:set-fullscreen", "app:open-data-folder",
    "install-mod", "delete-mod", "get-profiles", "create-profile", "rename-profile", "set-profile-icon", "delete-profile",
    "set-active-profile", "get-profile-mods", "set-mod-enabled", "set-mods-enabled", "set-performance-pack", "open-mods-folder", "add-local-mods",
    "check-update-profile-mods", "get-profile-favorite-servers", "save-profile-favorite-server", "export-profile-zip", "java:get-status", "java:ensure",
    "change-skin", "skin:resolve-player", "capes:list", "capes:add", "capes:activate", "capes:remove", "capes:gallery", "capes:image", "capes:sync", "shields:list", "shields:add", "shields:activate", "shields:remove", "cosmetics:list", "cosmetics:refresh", "cosmetics:image", "cosmetics:sync", "cosmetics:wear", "favorites:list", "favorites:set", "get-playtime", "get-system-ram", "list-assets", "install-asset", "delete-asset", "open-asset-folder", "skin:fetch-texture", "install-fabric", "install-forge", "install-neoforge", "get-loader-versions", "play",
    "import-modpack", "install-modpack-modrinth", "install-curated-modpack", "export-modpack", "java:get-preference", "java:choose-folder", "java:clear-preference",
    "exa:status", "exa:set-token", "exa:clear-token", "exa:request", "get-app-version", "check-app-update", "install-app-update", "get-app-update-status", "close-update-progress", "reveal-downloaded-update"
])
const INVOKE_PREFIXES = ["server:", "hytale:"]
const SEND = new Set(["update-ram"])
const ON = new Set([
    "install-progress", "java-progress", "profile-update-progress", "login-code", "login-code-close", "mc-closed", "mc-download-progress", "mc-ready", "play-error",
    "server:status", "server:console", "server:install-progress", "server:install-done",
    "hytale:session", "hytale:progress", "hytale:complete", "hytale:error", "hytale:running", "app-update-status"
])

const allowedInvoke = (c) => INVOKE.has(c) || INVOKE_PREFIXES.some(p => typeof c === "string" && c.startsWith(p))

contextBridge.exposeInMainWorld("shadowAPI", {
    invoke: (channel, ...args) => {
        if (!allowedInvoke(channel)) return Promise.reject(new Error("Kanal nicht erlaubt: " + channel))
        return ipcRenderer.invoke(channel, ...args)
    },
    send: (channel, ...args) => { if (SEND.has(channel)) ipcRenderer.send(channel, ...args) },
    on: (channel, listener) => {
        if (!ON.has(channel)) return
        ipcRenderer.on(channel, (event, ...args) => listener(event, ...args))
    },
    platform: process.platform
})
