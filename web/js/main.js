/* Wiring: toolbar, menus, keyboard, drag & drop, start-up. */
'use strict';

(() => {
    const app = $('#app');
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);

    async function openFiles(files) {
        const pdfs = [...files].filter(isPdf);
        if (!pdfs.length) return UI.toast('That isn\'t a PDF. Use Tools → Images to PDF for pictures.');
        if (panelOpen()) closePanel();
        await Viewer.open(pdfs[0]);
        if (pdfs.length > 1) UI.toast(`Opened ${pdfs[0].name}. To combine several PDFs use Tools → Merge.`, 4000);
    }

    async function pickAndOpen() {
        try {
            const files = await Platform.pickFiles();
            if (files.length) await openFiles(files);
        } catch (e) {
            UI.alert(String(e.message || e));
        }
    }

    /* ---------- toolbar ---------- */

    $('#btn-open').onclick = pickAndOpen;
    $('#open-zone').onclick = pickAndOpen;
    $('#btn-sidebar').onclick = () => Sidebar.show();
    $('#btn-prev').onclick = Viewer.prev;
    $('#btn-next').onclick = Viewer.next;
    $('#btn-zoom-in').onclick = Viewer.zoomIn;
    $('#btn-zoom-out').onclick = Viewer.zoomOut;
    $('#zoom-select').onchange = (e) => {
        const v = e.target.value;
        Viewer.setZoomValue(v === 'custom' ? Viewer.pdfViewer.currentScaleValue : v);
        $('#viewerContainer').focus({ preventScroll: true });
    };
    $('#btn-find').onclick = () => ($('#findbar').hidden ? Viewer.openFind() : Viewer.closeFind());
    $('#btn-tools').onclick = () => (panelOpen() ? closePanel() : openPanel());

    const pageInput = $('#page-input');
    pageInput.addEventListener('focus', () => pageInput.select());
    pageInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            Viewer.goToPage(pageInput.value);
            $('#viewerContainer').focus({ preventScroll: true });
        } else if (e.key === 'Escape') {
            pageInput.blur();
        }
    });
    pageInput.addEventListener('blur', Viewer.refreshPage);

    /* ---------- find bar ---------- */

    const findInput = $('#find-input');
    findInput.addEventListener('input', () => Viewer.find(''));
    findInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); Viewer.find('again', e.shiftKey); }
        if (e.key === 'Escape') { e.preventDefault(); Viewer.closeFind(); }
    });
    $('#find-next').onclick = () => Viewer.find('again', false);
    $('#find-prev').onclick = () => Viewer.find('again', true);
    $('#find-case').onchange = () => Viewer.find('casesensitivitychange');
    $('#find-word').onchange = () => Viewer.find('entirewordchange');
    $('#find-close').onclick = Viewer.closeFind;

    /* ---------- annotation bar ---------- */

    $('#edit-color').oninput = () => Viewer.editParam('color');
    $('#edit-size').oninput = () => Viewer.editParam('size');
    $('#edit-done').onclick = () => Viewer.setEditMode(null);
    $('#edit-undo').onclick = Viewer.undoEdit;
    $('#edit-redo').onclick = Viewer.redoEdit;

    /* ---------- "more" menu ---------- */

    const menu = $('#menu-more');
    const commands = {
        open: pickAndOpen,
        save: Viewer.save,
        saveAs: Viewer.saveAs,
        print: Viewer.print,
        draw: () => Viewer.setEditMode('ink'),
        text: () => Viewer.setEditMode('text'),
        rotateCw: () => Viewer.rotate(90),
        rotateCcw: () => Viewer.rotate(-90),
        night: () => Viewer.toggleNight(),
        present: () => Viewer.present(),
        fullscreen: Viewer.toggleFullscreen,
        properties: () => openPanel('metadata'),
        close: Viewer.close,
        shortcuts: () => $('#dlg-keys').showModal(),
    };

    function toggleMenu(on = menu.hidden) {
        menu.hidden = !on;
        $('#btn-more').setAttribute('aria-expanded', on);
        if (on) {
            $('#theme-select').value = Theme.get();
            menu.querySelector('button:not([hidden])')?.focus({ preventScroll: true });
        }
    }
    $('#btn-more').onclick = (e) => { e.stopPropagation(); toggleMenu(); };
    menu.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        if (b.dataset.cmd) { toggleMenu(false); commands[b.dataset.cmd]?.(); }
        if (b.dataset.scroll) Viewer.setScrollMode(+b.dataset.scroll);
        if (b.dataset.spread) Viewer.setSpreadMode(+b.dataset.spread);
        const z = b.dataset.zoom;
        if (z) z === 'in' ? Viewer.zoomIn() : z === 'out' ? Viewer.zoomOut() : Viewer.setZoomValue(z);
    });
    document.addEventListener('click', (e) => {
        if (!menu.hidden && !menu.contains(e.target)) toggleMenu(false);
    });
    const themeSelect = $('#theme-select');
    themeSelect.innerHTML = Theme.THEMES.map(([id, name]) => `<option value="${id}">${name}</option>`).join('');
    themeSelect.value = Theme.get();
    themeSelect.onchange = () => Theme.set(themeSelect.value);

    // Arrow keys inside the menu (the theme <select> keeps its own).
    menu.addEventListener('keydown', (e) => {
        if (!['ArrowDown', 'ArrowUp'].includes(e.key) || e.target.tagName === 'SELECT') return;
        e.preventDefault();
        const items = $$('button', menu).filter((b) => b.offsetParent);
        const i = items.indexOf(document.activeElement);
        items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    });

    /* ---------- keyboard ---------- */

    const typing = (t) => t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName);

    window.addEventListener('keydown', (e) => {
        const mod = mac ? e.metaKey : e.ctrlKey;
        const k = e.key;
        const doc = Viewer.hasDoc();

        // Escape unwinds whatever is on top.
        if (k === 'Escape') {
            if ($('dialog[open]')) return;
            if (!menu.hidden) return toggleMenu(false);
            if (panelOpen()) return closePanel();
            if (Viewer.isPresenting()) return Viewer.present(false);
            if (Viewer.isEditing() && !typing(e.target)) return Viewer.setEditMode(null);
            if (!$('#findbar').hidden) return Viewer.closeFind();
            if (Sidebar.isOpen() && innerWidth < 800) return Sidebar.show(false);
            return;
        }

        if (mod && !e.altKey) {
            const key = k.toLowerCase();
            // Undo page edits — unless the annotation editor or a text field owns Ctrl+Z.
            if (key === 'z' && !e.shiftKey && !typing(e.target) && !Viewer.isEditing() && Viewer.canUndo()) {
                e.preventDefault();
                return Viewer.undoPages();
            }
            const act = {
                o: pickAndOpen,
                s: e.shiftKey ? Viewer.saveAs : Viewer.save,
                p: Viewer.print,
                f: Viewer.openFind,
                g: e.shiftKey ? Viewer.findPrev : Viewer.findNext,
                l: () => Viewer.present(),
                '=': Viewer.zoomIn, '+': Viewer.zoomIn, '-': Viewer.zoomOut, '_': Viewer.zoomOut,
                '0': () => Viewer.setZoomValue('auto'),
            }[key];
            if (act && (doc || key === 'o')) {
                e.preventDefault();
                act();
            }
            return;
        }

        if (k === 'F11') { e.preventDefault(); return Viewer.toggleFullscreen(); }
        if (k === 'F3') { e.preventDefault(); return e.shiftKey ? Viewer.findPrev() : Viewer.findNext(); }
        if (k === 'F4') { e.preventDefault(); return doc && Sidebar.show(); }
        if (e.altKey && (k === 'ArrowLeft' || k === 'ArrowRight')) {
            e.preventDefault();
            return k === 'ArrowLeft' ? Viewer.back() : Viewer.forward();
        }

        if (typing(e.target) || e.ctrlKey || e.metaKey || e.altKey || $('dialog[open]') || panelOpen()) return;
        if (k === '?') return $('#dlg-keys').showModal();
        if (k === 't') return openPanel();
        if (!doc || Viewer.isEditing()) return;

        const c = $('#viewerContainer');
        const fitsWide = c.scrollWidth <= c.clientWidth;
        const pageMode = Viewer.pdfViewer.scrollMode === pdfjsViewer.ScrollMode.PAGE || Viewer.isPresenting();
        const act = {
            n: Viewer.next, j: Viewer.next, p: Viewer.prev, k: Viewer.prev,
            Home: Viewer.first, End: Viewer.last,
            g: () => $('#page-input').focus(),
            r: () => Viewer.rotate(90), R: () => Viewer.rotate(-90),
            i: () => Viewer.toggleNight(),
            w: () => Viewer.setZoomValue('page-width'),
            f: () => Viewer.setZoomValue('page-fit'),
            // Arrows turn pages when there's nothing to scroll sideways.
            ArrowRight: fitsWide || pageMode ? Viewer.next : null,
            ArrowLeft: fitsWide || pageMode ? Viewer.prev : null,
            ...(pageMode && {
                ArrowDown: Viewer.next, ArrowUp: Viewer.prev,
                PageDown: Viewer.next, PageUp: Viewer.prev,
                ' ': e.shiftKey ? Viewer.prev : Viewer.next,
            }),
        }[k];
        if (act) {
            e.preventDefault();
            act();
        }
    });

    /* ---------- drag & drop anywhere ---------- */

    let dragDepth = 0;
    const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
    window.addEventListener('dragenter', (e) => {
        if (!hasFiles(e) || panelOpen()) return;
        dragDepth++;
        $('#drop-overlay').hidden = false;
    });
    window.addEventListener('dragleave', () => {
        if (--dragDepth <= 0) { dragDepth = 0; $('#drop-overlay').hidden = true; }
    });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
        e.preventDefault();
        dragDepth = 0;
        $('#drop-overlay').hidden = true;
        if (panelOpen()) {
            if (!$('#tool').hidden) addFiles(e.dataTransfer.files);
            return;
        }
        if (e.dataTransfer.files.length) openFiles(e.dataTransfer.files);
    });

    /* ---------- tools <-> viewer ---------- */

    toolHooks.currentFile = Viewer.currentFile;
    toolHooks.openResult = (file) => Viewer.open(file);
    initTools();
    $('#welcome-tools').innerHTML = toolCards();
    $('#welcome-tools').addEventListener('click', (e) => {
        const card = e.target.closest('[data-tool]');
        if (card) openPanel(card.dataset.tool);
    });

    /* ---------- start ---------- */

    if (!mac) $$('kbd').forEach((k) => (k.textContent = k.textContent.replace('⌘', 'Ctrl')));
    else $$('kbd').forEach((k) => (k.textContent = k.textContent.replace(/Ctrl ?/, '⌘')));

    Recent.render();
    Platform.onOpenFiles(openFiles);
    Platform.guardClose(Viewer.isDirty, () => UI.confirm('You have unsaved changes. Close anyway?', 'Close'));
    $('#viewerContainer').focus({ preventScroll: true });

    // Installable/offline when served over HTTPS (or localhost). Not used in the desktop app or file://.
    const servable = location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname);
    if (!Platform.desktop && servable && 'serviceWorker' in navigator) {
        navigator.serviceWorker.register('sw.js').catch((e) => console.warn('service worker:', e));
    }
})();
