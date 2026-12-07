/* The one place that knows whether we're in a browser or the Tauri desktop shell.
   Everything else asks Platform to open, save, print, etc. */
'use strict';

const Platform = (() => {
    const T = window.__TAURI__;
    const desktop = !!T;
    const invoke = T?.core.invoke;
    const win = T?.window.getCurrentWindow();

    const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp' };

    function mimeFor(name) {
        const ext = name.split('.').pop().toLowerCase();
        return ext === 'pdf' ? 'application/pdf' : IMAGE_TYPES[ext] || 'application/octet-stream';
    }

    const fileName = (path) => path.split(/[\\/]/).pop();

    // Binary IPC: data goes as the raw body, everything else in (percent-encoded) headers.
    async function send(cmd, blob, headers) {
        const enc = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, encodeURIComponent(v)]));
        return invoke(cmd, new Uint8Array(await blob.arrayBuffer()), { headers: enc });
    }

    async function readPath(path) {
        const buf = await invoke('read_file', { path });
        const file = new File([buf], fileName(path), { type: mimeFor(path) });
        file.path = path;
        return file;
    }

    function webPick({ multiple, accept }) {
        return new Promise((resolve) => {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = accept;
            input.multiple = multiple;
            input.onchange = () => resolve([...input.files]);
            input.oncancel = () => resolve([]);
            input.click();
        });
    }

    function webDownload(name, blob) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }

    return {
        desktop,
        fileName,

        /** Ask the user for files. Desktop files carry a `.path` so they can be saved back. */
        async pickFiles({ multiple = false, images = false } = {}) {
            if (!desktop) return webPick({ multiple, accept: images ? '.pdf,application/pdf,image/*' : '.pdf,application/pdf' });
            const paths = await invoke('open_dialog', { multiple, images });
            return Promise.all(paths.map(readPath));
        },

        readPath,

        /** Save As. Resolves to the saved path (desktop), true (browser download), or null if cancelled. */
        async saveAs(name, blob) {
            if (!desktop) { webDownload(name, blob); return true; }
            return send('save_file', blob, { name });
        },

        /** Overwrite a file previously opened from disk (desktop only). */
        async overwrite(path, blob) {
            return send('overwrite_file', blob, { path });
        },

        /** Several output files: a folder on desktop, a ZIP download in the browser. */
        async saveAll(files, zipName) {
            if (desktop) {
                const dir = await invoke('pick_folder');
                if (!dir) return null;
                for (const f of files) await send('write_into_folder', f.blob, { dir, name: f.name });
                return dir;
            }
            const zip = new JSZip();
            files.forEach((f) => zip.file(f.name, f.blob));
            webDownload(zipName, await zip.generateAsync({ type: 'blob' }));
            return true;
        },

        setTitle(title) {
            document.title = title;
            win?.setTitle(title).catch(() => {});
        },

        openExternal(url) {
            if (desktop) invoke('plugin:opener|open_url', { url }).catch((e) => console.error(e));
            else window.open(url, '_blank', 'noopener,noreferrer');
        },

        print() {
            if (desktop) return invoke('print_window');
            window.print();
        },

        async isFullscreen() {
            return desktop ? win.isFullscreen() : !!document.fullscreenElement;
        },

        async setFullscreen(on) {
            if (desktop) return win.setFullscreen(on);
            if (on && !document.fullscreenElement) return document.documentElement.requestFullscreen?.();
            if (!on && document.fullscreenElement) return document.exitFullscreen();
        },

        /** Listen for fullscreen changes from either source. */
        onFullscreenChange(cb) {
            document.addEventListener('fullscreenchange', () => cb(!!document.fullscreenElement));
            win?.onResized(async () => cb(await win.isFullscreen()));
        },

        /** Files the OS asked us to open (file association, command line, second launch, PWA launch). */
        onOpenFiles(cb) {
            if (desktop) {
                const pull = async () => {
                    const paths = await invoke('take_pending_files');
                    if (paths.length) cb(await Promise.all(paths.map(readPath)));
                };
                T.event.listen('open-files', pull);
                pull();
            } else if ('launchQueue' in window) {
                window.launchQueue.setConsumer(async (params) => {
                    const files = await Promise.all((params.files || []).map((h) => h.getFile()));
                    if (files.length) cb(files);
                });
            }
        },

        /** Ask before the window closes while there are unsaved changes. */
        guardClose(isDirty, confirmFn) {
            if (desktop) {
                win.onCloseRequested(async (e) => {
                    if (isDirty() && !(await confirmFn())) e.preventDefault();
                });
            } else {
                window.addEventListener('beforeunload', (e) => {
                    if (isDirty()) { e.preventDefault(); e.returnValue = ''; }
                });
            }
        },
    };
})();
