/* The viewer: PDF.js's PDFViewer component (virtualised rendering, text selection,
   links, find, forms, annotation editors) plus everything around it — zoom
   gestures, sidebar, page/zoom controls, saving, printing, presentation. */
'use strict';

const Viewer = (() => {
    const { EventBus, PDFViewer, PDFLinkService, PDFFindController, PDFHistory, LinkTarget, ScrollMode, SpreadMode, FindState } = pdfjsViewer;
    const { AnnotationEditorType: EditorType, AnnotationEditorParamsType: EditorParam, AnnotationMode } = pdfjsLib;

    const app = $('#app');
    const container = $('#viewerContainer');
    const MIN_SCALE = 0.1;
    const MAX_SCALE = 10;
    const PRESETS = ['auto', 'page-width', 'page-fit', 'page-actual'];
    const coarse = matchMedia('(pointer: coarse)').matches;
    const narrow = () => innerWidth < 800;

    const eventBus = new EventBus();
    const linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK, externalLinkRel: 'noopener noreferrer nofollow' });
    const findController = new PDFFindController({ eventBus, linkService });
    const pdfViewer = new PDFViewer({
        container,
        eventBus,
        linkService,
        findController,
        annotationMode: AnnotationMode.ENABLE_FORMS,
        annotationEditorMode: EditorType.NONE,
        // PDF.js 3.11 calls altTextManager.destroy() unguarded whenever the document
        // changes; without one, opening a second PDF throws. Alt text is only used by
        // the image-stamp editor, which we don't offer.
        altTextManager: { destroy() {}, editAltText() {} },
        // Phones and tablets run out of canvas memory long before desktops do;
        // past this size PDF.js scales the bitmap with CSS instead.
        maxCanvasPixels: coarse ? 2 ** 22 : 2 ** 24,
        // On phones the decorative page borders cost ~5% of the width.
        removePageBorders: innerWidth < 640,
    });
    linkService.setViewer(pdfViewer);
    const history = new PDFHistory({ linkService, eventBus });
    linkService.setHistory(history);

    let doc = null; // { pdf, file, name, path, fp, labels }
    let formsDirty = false;  // form fields / annotations changed in PDF.js
    let pagesEdited = false; // pages reordered, deleted, inserted or rotated
    let snapshotting = false;
    let undoStack = [];      // earlier versions of the file, for undoing page edits
    let pendingView = null;  // where to land after reloading an edited document
    const isDirty = () => formsDirty || pagesEdited;
    let loadToken = 0;

    /* ---------- open / close ---------- */

    // `edit` is set when reloading the same document after a page edit: keep its
    // name/path, view and undo history, and mark it unsaved.
    async function open(file, edit = null) {
        if (!edit && !(await confirmDiscard())) return false;
        const token = ++loadToken;
        progress(0);
        let pdf;
        try {
            pdf = await openPdfjs(file, ({ loaded, total }) => token === loadToken && progress(total ? loaded / total : null));
        } catch (e) {
            if (token === loadToken) {
                progress(false);
                if (e?.name !== 'PasswordException') UI.alert(`Couldn't open ${file.name}: ${e.message || e}`);
            }
            return false;
        }
        if (token !== loadToken) { pdf.destroy(); return false; }

        const old = doc?.pdf;
        const prev = doc;
        doc = edit
            ? { ...prev, pdf, file, fp: pdf.fingerprints[0], labels: null }
            : { pdf, file, name: file.name, path: file.path || null, fp: pdf.fingerprints[0], labels: null };
        if (!edit) undoStack = [];
        pendingView = edit && {
            page: edit.page, scale: pdfViewer.currentScaleValue, rotation: pdfViewer.pagesRotation,
            scroll: pdfViewer.scrollMode, spread: pdfViewer.spreadMode,
        };
        formsDirty = false;
        setPagesEdited(!!edit?.edited);
        pdf.annotationStorage.onSetModified = () => doc?.pdf === pdf && setFormsDirty(true);
        pdf.annotationStorage.onResetModified = () => doc?.pdf === pdf && !snapshotting && setFormsDirty(false);

        app.classList.remove('no-doc'); // the container must have its real size before layout
        setEditMode(null);
        resetEditorHistory();
        pdfViewer.setDocument(pdf);
        linkService.setDocument(pdf, null);
        findController.setDocument(pdf);
        old?.destroy();
        try {
            history.initialize({ fingerprint: doc.fp, resetHistory: true, updateUrl: false });
        } catch (_) { /* history API unavailable (some file:// contexts) — links still work */ }

        $('#page-count').textContent = '';
        Sidebar.load(pdf, edit?.select);
        pdf.getPageLabels().then((labels) => {
            if (token !== loadToken || !labels) return;
            // Ignore labels that are just "1, 2, 3…".
            if (labels.every((l, i) => l === String(i + 1))) return;
            doc.labels = labels;
            pdfViewer.setPageLabels(labels);
            Sidebar.setLabels(labels);
        }).catch(() => {});

        if (doc.path && !edit) Recent.add(doc.path, doc.name);
        updateTitle();
        progress(false);
        if ($('#findbar').hidden === false && $('#find-input').value) find('');
        if (!edit) container.focus({ preventScroll: true });
        return true;
    }

    async function close() {
        if (!doc || !(await confirmDiscard())) return;
        loadToken++;
        if (presenting) await present(false);
        setEditMode(null);
        pdfViewer.setDocument(null);
        linkService.setDocument(null);
        findController.setDocument(null);
        doc.pdf.destroy();
        doc = null;
        undoStack = [];
        formsDirty = false;
        setPagesEdited(false);
        Sidebar.clear();
        clearPrint();
        app.classList.add('no-doc');
        closeFind();
        updateTitle();
    }

    async function confirmDiscard() {
        if (!doc || !isDirty()) return true;
        return UI.confirm(`${doc.name} has unsaved changes. Discard them?`, 'Discard');
    }

    function setFormsDirty(d) {
        formsDirty = d;
        updateTitle();
    }

    function setPagesEdited(d) {
        pagesEdited = d;
        updateTitle();
    }

    function updateTitle() {
        const name = doc ? `${isDirty() ? '• ' : ''}${doc.name}` : '';
        $('#doc-name').textContent = name;
        $('#doc-name').title = doc?.path || doc?.name || '';
        Platform.setTitle(doc ? `${name} — PDF Tools` : 'PDF Tools');
    }

    function progress(v) {
        const bar = $('#progress');
        bar.hidden = v === false;
        bar.classList.toggle('indeterminate', v === null);
        if (typeof v === 'number') bar.firstElementChild.style.width = `${Math.round(v * 100)}%`;
    }

    /* ---------- saving ---------- */

    // The document as it is now: its bytes, re-saved with any form/annotation edits.
    async function currentFile() {
        if (!doc) return null;
        if (!formsDirty) return doc.file;
        // saveDocument() clears PDF.js's "modified" flag, but a snapshot isn't a save:
        // keep our own dirty state so unsaved edits are still guarded.
        snapshotting = true;
        let bytes;
        try {
            bytes = await doc.pdf.saveDocument();
        } finally {
            snapshotting = false;
        }
        return new File([await liftFieldValues(bytes)], doc.name, { type: 'application/pdf' });
    }

    // PDF.js 3.x stores a filled-in value on the widget when the widget and its form
    // field are separate objects. Acrobat and others read the field, so move it there.
    async function liftFieldValues(bytes) {
        try {
            const lib = await PDFDocument.load(bytes, { updateMetadata: false });
            const V = PDFLib.PDFName.of('V');
            let moved = false;
            for (const field of lib.getForm().getFields()) {
                const af = field.acroField;
                for (const w of af.getWidgets()) {
                    const v = w.dict.get(V);
                    if (v && w.dict !== af.dict) {
                        af.dict.set(V, v);
                        w.dict.delete(V);
                        moved = true;
                    }
                }
            }
            return moved ? await lib.save({ updateFieldAppearances: false }) : bytes;
        } catch (_) {
            return bytes; // e.g. encrypted — keep PDF.js's output as is
        }
    }

    async function save() {
        if (!doc) return;
        if (!Platform.desktop || !doc.path) return saveAs();
        if (!isDirty()) return UI.toast('No changes to save.');
        try {
            const file = await currentFile();
            await Platform.overwrite(doc.path, file);
            savedAs(file, doc.path);
            UI.toast(`Saved ${doc.name}`);
        } catch (e) {
            UI.alert(`Couldn't save: ${e.message || e}`);
        }
    }

    async function saveAs() {
        if (!doc) return;
        try {
            const file = await currentFile();
            const where = await Platform.saveAs(doc.name, file);
            if (!where) return;
            savedAs(file, typeof where === 'string' ? where : null);
            if (typeof where === 'string') UI.toast(`Saved ${where}`);
        } catch (e) {
            UI.alert(`Couldn't save: ${e.message || e}`);
        }
    }

    function savedAs(file, path) {
        if (path) {
            doc.path = path;
            doc.name = Platform.fileName(path);
            Recent.add(path, doc.name);
        }
        doc.file = new File([file], doc.name, { type: 'application/pdf' });
        formsDirty = false;
        setPagesEdited(false);
    }

    /* ---------- page editing (from the sidebar) ---------- */

    // Apply `fn` to a pdf-lib copy of the current document and reload it. Editing in
    // place (rather than copying pages to a new file) keeps outline, forms and metadata.
    // `fn` returns { page, select } — where to land and which pages to select after.
    let editing = false;
    async function editPages(fn, message) {
        if (!doc || editing) return;
        editing = true;
        progress(null);
        try {
            const before = await currentFile();
            let lib;
            try {
                lib = await PDFDocument.load(await before.arrayBuffer(), { updateMetadata: false });
            } catch (e) {
                throw new Error(/encrypt/i.test(e.message)
                    ? 'This PDF is encrypted, so its pages can\'t be edited. Run it through Tools → Compress / Unlock first.'
                    : e.message);
            }
            const result = fn(lib);
            if (!result) return;
            const bytes = await lib.save({ updateFieldAppearances: false });
            undoStack.push({ file: before, page: pdfViewer.currentPageNumber, edited: isDirty() });
            if (undoStack.length > 30) undoStack.shift();
            await open(new File([bytes], doc.name, { type: 'application/pdf' }), { ...result, edited: true });
            if (message) UI.toast(`${message} — ${navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl+'}Z to undo`);
        } catch (e) {
            UI.alert(`Couldn't change pages: ${e.message || e}`);
        } finally {
            editing = false;
            progress(false);
        }
    }

    async function undoPages() {
        const last = undoStack.pop();
        if (!last || !doc || editing) return UI.toast('Nothing to undo');
        await open(last.file, { page: last.page, select: [last.page], edited: last.edited });
    }

    const pagesLabel = (n) => `${n} page${n === 1 ? '' : 's'}`;

    // `pages` are 1-based page numbers.
    function deletePages(pages) {
        return editPages((lib) => {
            const total = lib.getPageCount();
            const drop = [...new Set(pages)].filter((n) => n >= 1 && n <= total).sort((a, b) => b - a);
            if (drop.length >= total) {
                UI.alert('A PDF needs at least one page — you can\'t delete them all.');
                return null;
            }
            drop.forEach((n) => lib.removePage(n - 1));
            const land = Math.min(drop[drop.length - 1], total - drop.length);
            return { page: land, select: [land] };
        }, `Deleted ${pagesLabel(pages.length)}`);
    }

    function rotatePages(pages, delta) {
        return editPages((lib) => {
            for (const n of pages) {
                const p = lib.getPage(n - 1);
                p.setRotation(PDFLib.degrees((p.getRotation().angle + delta + 360) % 360));
            }
            return { page: pdfViewer.currentPageNumber, select: pages };
        });
    }

    // A blank page the same size and orientation as its neighbour, after page `after` (0 = at the start).
    function insertBlank(after) {
        return editPages((lib) => {
            const ref = lib.getPage(Math.max(0, after - 1));
            const { width, height } = ref.getMediaBox();
            const blank = lib.insertPage(after, [width, height]);
            blank.setRotation(ref.getRotation());
            return { page: after + 1, select: [after + 1] };
        }, 'Inserted a blank page');
    }

    // `order` lists the current page numbers in their new order.
    function reorderPages(order, select) {
        return editPages((lib) => {
            const pages = lib.getPages();
            order.forEach((n, i) => {
                const page = pages[n - 1];
                const at = lib.getPages().indexOf(page);
                if (at !== i) {
                    lib.removePage(at);
                    lib.insertPage(i, page);
                }
            });
            return { page: select[0], select };
        }, `Moved ${pagesLabel(select.length)}`);
    }

    /* ---------- zoom ---------- */

    // Where a screen point falls on a page, as fractions of that page — so we can
    // put the same spot back under the pointer/fingers after the scale changes.
    function anchorAt(x, y) {
        let best = null;
        let bestDist = Infinity;
        for (const { view } of pdfViewer._getVisiblePages().views) {
            const r = view.div.getBoundingClientRect();
            const dx = Math.max(r.left - x, 0, x - r.right);
            const dy = Math.max(r.top - y, 0, y - r.bottom);
            const d = dx * dx + dy * dy;
            if (d < bestDist) {
                bestDist = d;
                best = { div: view.div, fx: (x - r.left) / r.width, fy: (y - r.top) / r.height };
            }
        }
        return best;
    }

    function restoreAnchor(a, x, y) {
        const r = a.div.getBoundingClientRect();
        container.scrollLeft += r.left + a.fx * r.width - x;
        container.scrollTop += r.top + a.fy * r.height - y;
    }

    function setScale(target, x, y, anchor, drawingDelay = 400) {
        if (!doc) return;
        target = Math.min(MAX_SCALE, Math.max(MIN_SCALE, target));
        const cur = pdfViewer.currentScale;
        if (x == null) {
            const r = container.getBoundingClientRect();
            x = r.left + r.width / 2;
            y = r.top + r.height / 2;
        }
        anchor ??= anchorAt(x, y);
        // increase/decreaseScale re-render lazily (CSS-scaled until the gesture pauses).
        if (target > cur * 1.001) pdfViewer.increaseScale({ scaleFactor: target / cur, drawingDelay });
        else if (target < cur * 0.999) pdfViewer.decreaseScale({ scaleFactor: target / cur, drawingDelay });
        if (anchor) restoreAnchor(anchor, x, y);
    }

    // Gestures send many small steps; PDF.js rounds each scale to 1%, so track the
    // unrounded value ourselves for the length of a gesture.
    let gestureScale = null;
    let gestureTimer;
    let zoomFrame = 0;
    let zoomReq = null;

    function gestureZoom(scale, x, y, anchor) {
        gestureScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
        zoomReq = { scale: gestureScale, x, y, anchor };
        clearTimeout(gestureTimer);
        gestureTimer = setTimeout(() => (gestureScale = null), 250);
        if (!zoomFrame) {
            zoomFrame = requestAnimationFrame(() => {
                zoomFrame = 0;
                setScale(zoomReq.scale, zoomReq.x, zoomReq.y, zoomReq.anchor);
            });
        }
    }
    const baseScale = () => gestureScale ?? pdfViewer.currentScale;

    function zoomIn() { setScale(nextStep(baseScale(), 1)); }
    function zoomOut() { setScale(nextStep(baseScale(), -1)); }
    function nextStep(s, dir) {
        const steps = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6.5, 8, 10];
        return dir > 0 ? steps.find((v) => v > s * 1.01) ?? MAX_SCALE : [...steps].reverse().find((v) => v < s * 0.99) ?? MIN_SCALE;
    }

    function setZoomValue(v) {
        if (!doc) return;
        pdfViewer.currentScaleValue = v;
    }

    // Ctrl/⌘ + wheel, and trackpad pinch in Chromium/Firefox (sent as ctrl+wheel).
    container.addEventListener('wheel', (e) => {
        if (!doc) return;
        if (presenting && !e.ctrlKey) {
            e.preventDefault();
            wheelFlip(e.deltaY || e.deltaX);
            return;
        }
        if (!(e.ctrlKey || e.metaKey)) return;
        e.preventDefault();
        const px = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
        const factor = Math.min(1.25, Math.max(0.8, Math.exp(-px / 100)));
        gestureZoom(baseScale() * factor, e.clientX, e.clientY);
    }, { passive: false });

    // Safari / WebKit trackpad pinch. On touch devices the touch handlers do this.
    let webkitBase = null;
    container.addEventListener('gesturestart', (e) => { e.preventDefault(); webkitBase = pdfViewer.currentScale; });
    container.addEventListener('gesturechange', (e) => {
        e.preventDefault();
        if (webkitBase && !pinch && doc) gestureZoom(webkitBase * e.scale, e.clientX, e.clientY);
    });
    container.addEventListener('gestureend', (e) => { e.preventDefault(); webkitBase = null; });

    // Touch: two-finger pinch (zoom + pan together), double-tap to zoom.
    let pinch = null;
    let tap = null;
    let lastTap = null;
    const mid = (a, b) => [(a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2];
    const dist = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

    container.addEventListener('touchstart', (e) => {
        if (!doc) return;
        if (e.touches.length === 2) {
            e.preventDefault();
            const [a, b] = e.touches;
            const [x, y] = mid(a, b);
            pinch = { d0: dist(a, b) || 1, s0: pdfViewer.currentScale, anchor: anchorAt(x, y) };
            tap = null;
        } else if (e.touches.length === 1) {
            const t = e.touches[0];
            tap = { x: t.clientX, y: t.clientY, t: performance.now() };
        } else {
            tap = null;
        }
    }, { passive: false });

    container.addEventListener('touchmove', (e) => {
        if (tap && e.touches.length === 1) {
            const t = e.touches[0];
            if (Math.hypot(t.clientX - tap.x, t.clientY - tap.y) > 10) tap = null;
        }
        if (!pinch || e.touches.length !== 2) return;
        e.preventDefault();
        const [a, b] = e.touches;
        const [x, y] = mid(a, b);
        gestureZoom(pinch.s0 * (dist(a, b) / pinch.d0), x, y, pinch.anchor);
    }, { passive: false });

    container.addEventListener('touchend', (e) => {
        if (e.touches.length < 2) pinch = null;
        if (!tap || e.touches.length || e.changedTouches.length !== 1) return;
        const now = performance.now();
        if (now - tap.t > 300) { tap = null; return; }
        if (lastTap && now - lastTap.t < 350 && Math.hypot(tap.x - lastTap.x, tap.y - lastTap.y) < 30) {
            e.preventDefault();
            doubleTap(tap.x, tap.y);
            lastTap = null;
        } else {
            lastTap = { ...tap, t: now };
        }
        tap = null;
    }, { passive: false });

    function fitWidthScale() {
        const view = pdfViewer.getPageView(pdfViewer.currentPageNumber - 1);
        if (!view) return pdfViewer.currentScale;
        return ((container.clientWidth - 24) / view.width) * view.scale;
    }

    function doubleTap(x, y) {
        const fit = fitWidthScale();
        if (pdfViewer.currentScale > fit * 1.15) setScale(fit, x, y, undefined, 0);
        else setScale(fit * 2.5, x, y, undefined, 0);
    }

    // Keep "fit" zoom levels fitted when the window or sidebar changes size.
    let lastWidth = 0;
    let lastHeight = 0;
    new ResizeObserver(() => {
        const w = container.clientWidth;
        const h = container.clientHeight;
        if (!doc || !w || (w === lastWidth && h === lastHeight)) return;
        lastWidth = w;
        lastHeight = h;
        if (PRESETS.includes(pdfViewer.currentScaleValue)) pdfViewer.currentScaleValue = pdfViewer.currentScaleValue;
    }).observe(container);

    /* ---------- toolbar sync ---------- */

    const zoomSelect = $('#zoom-select');
    const customZoom = $('#zoom-custom');

    eventBus.on('scalechanging', ({ scale, presetValue }) => {
        const pct = `${Math.round(scale * 100)}%`;
        $$('[data-zoom]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.zoom === pdfViewer.currentScaleValue));
        $('[data-zoom=auto]').title = `Automatic — now ${pct}`;
        if (presetValue && PRESETS.includes(presetValue)) {
            zoomSelect.value = presetValue;
            customZoom.hidden = true;
        } else {
            const match = [...zoomSelect.options].find((o) => o.value !== 'custom' && !PRESETS.includes(o.value) && Math.abs(+o.value - scale) < 0.001);
            customZoom.hidden = !!match;
            customZoom.textContent = pct;
            zoomSelect.value = match ? match.value : 'custom';
        }
        zoomSelect.title = `Zoom: ${pct}`;
    });

    eventBus.on('pagechanging', ({ pageNumber }) => syncPage(pageNumber));

    eventBus.on('pagesinit', () => {
        restoreView();
        syncPage(pdfViewer.currentPageNumber);
    });

    function syncPage(n) {
        if (!doc) return;
        const total = pdfViewer.pagesCount;
        const input = $('#page-input');
        if (document.activeElement !== input) input.value = doc.labels?.[n - 1] ?? n;
        input.size = Math.max(2, String(input.value).length);
        $('#page-count').textContent = doc.labels && !compact.matches ? `(${n} of ${total})` : `/ ${total}`;
        $('#btn-prev').disabled = n <= 1;
        $('#btn-next').disabled = n >= total;
        Sidebar.setCurrent(n);
    }

    const compact = matchMedia('(max-width: 640px)');
    compact.addEventListener('change', () => doc && syncPage(pdfViewer.currentPageNumber));

    function goToPage(value) {
        if (!doc) return;
        const v = String(value).trim();
        if (!(doc.labels && doc.labels.includes(v)) && !(+v >= 1 && +v <= pdfViewer.pagesCount)) {
            UI.toast(`No page "${v}"`);
        } else {
            pdfViewer.currentPageLabel = v;
        }
        syncPage(pdfViewer.currentPageNumber);
    }

    const next = () => doc && pdfViewer.nextPage();
    const prev = () => doc && pdfViewer.previousPage();
    const first = () => doc && (pdfViewer.currentPageNumber = 1);
    const last = () => doc && (pdfViewer.currentPageNumber = pdfViewer.pagesCount);

    /* ---------- remembered position per document ---------- */

    const VIEW_KEY = 'pdftools.views';
    const readViews = () => { try { return JSON.parse(localStorage.getItem(VIEW_KEY)) || {}; } catch (_) { return {}; } };
    let saveViewTimer;

    eventBus.on('updateviewarea', ({ location }) => {
        if (!doc || !location) return;
        clearTimeout(saveViewTimer);
        const fp = doc.fp;
        saveViewTimer = setTimeout(() => {
            const views = readViews();
            delete views[fp];
            views[fp] = {
                page: location.pageNumber, left: location.left, top: location.top,
                scale: pdfViewer.currentScaleValue, rotation: pdfViewer.pagesRotation,
                scroll: pdfViewer.scrollMode, spread: pdfViewer.spreadMode,
            };
            const keys = Object.keys(views);
            keys.slice(0, Math.max(0, keys.length - 200)).forEach((k) => delete views[k]);
            try { localStorage.setItem(VIEW_KEY, JSON.stringify(views)); } catch (_) { /* storage full/blocked */ }
        }, 400);
    });

    function restoreView() {
        const v = pendingView || readViews()[doc.fp];
        pendingView = null;
        if (!v) {
            pdfViewer.currentScaleValue = 'auto';
            return;
        }
        pdfViewer.pagesRotation = v.rotation || 0;
        if (v.scroll != null) pdfViewer.scrollMode = v.scroll;
        if (v.spread != null) pdfViewer.spreadMode = v.spread;
        pdfViewer.currentScaleValue = v.scale || 'auto';
        const pageNumber = Math.min(v.page, pdfViewer.pagesCount);
        if (v.top == null) {
            if (pageNumber > 1) pdfViewer.scrollPageIntoView({ pageNumber });
        } else if (v.page > 1 || v.top) {
            pdfViewer.scrollPageIntoView({
                pageNumber,
                destArray: [null, { name: 'XYZ' }, v.left, v.top, null],
                allowNegativeOffset: true,
            });
        }
        syncModes();
    }

    /* ---------- view modes ---------- */

    function setScrollMode(m) { if (doc) { pdfViewer.scrollMode = m; syncModes(); } }
    function setSpreadMode(m) { if (doc) { pdfViewer.spreadMode = m; syncModes(); } }
    function rotate(delta) { if (doc) pdfViewer.pagesRotation = (pdfViewer.pagesRotation + delta + 360) % 360; }

    function syncModes() {
        $$('[data-scroll]').forEach((b) => b.setAttribute('aria-pressed', +b.dataset.scroll === pdfViewer.scrollMode));
        $$('[data-spread]').forEach((b) => b.setAttribute('aria-pressed', +b.dataset.spread === pdfViewer.spreadMode));
        $('[data-cmd=night]').setAttribute('aria-checked', app.classList.contains('night'));
    }
    eventBus.on('scrollmodechanged', syncModes);
    eventBus.on('spreadmodechanged', syncModes);

    function toggleNight(on = !app.classList.contains('night')) {
        app.classList.toggle('night', on);
        try { localStorage.setItem('pdftools.night', on ? '1' : ''); } catch (_) { /* ignore */ }
        syncModes();
    }
    try { if (localStorage.getItem('pdftools.night')) app.classList.add('night'); } catch (_) { /* ignore */ }

    /* ---------- presentation ---------- */

    let presenting = null;
    let flipAt = 0;

    async function present(on = !presenting) {
        if (!doc) return;
        if (on && !presenting) {
            presenting = { scroll: pdfViewer.scrollMode, spread: pdfViewer.spreadMode, scale: pdfViewer.currentScaleValue, since: Date.now() };
            app.classList.add('presenting');
            setEditMode(null);
            pdfViewer.scrollMode = ScrollMode.PAGE;
            pdfViewer.spreadMode = SpreadMode.NONE;
            pdfViewer.currentScaleValue = 'page-fit';
            await Platform.setFullscreen(true).catch(() => {});
            container.focus({ preventScroll: true });
            UI.toast('Presentation — click or → for next page, Esc to exit', 2500);
        } else if (!on && presenting) {
            const p = presenting;
            presenting = null;
            app.classList.remove('presenting');
            await Platform.setFullscreen(false).catch(() => {});
            pdfViewer.scrollMode = p.scroll;
            pdfViewer.spreadMode = p.spread;
            pdfViewer.currentScaleValue = p.scale;
        }
        syncModes();
    }

    function wheelFlip(delta) {
        const now = performance.now();
        if (Math.abs(delta) < 4 || now - flipAt < 350) return;
        flipAt = now;
        delta > 0 ? next() : prev();
    }

    container.addEventListener('click', (e) => {
        if (!presenting || e.target.closest('a, input, textarea, select, button')) return;
        if (window.getSelection()?.toString()) return;
        e.clientX < container.clientWidth / 4 ? prev() : next();
    });

    Platform.onFullscreenChange((fs) => {
        // Leaving full screen (e.g. Esc handled by the OS) also leaves presentation.
        if (!fs && presenting && Date.now() - presenting.since > 1500) present(false);
    });

    async function toggleFullscreen() {
        if (presenting) return present(false);
        Platform.setFullscreen(!(await Platform.isFullscreen())).catch(() => {});
    }

    /* ---------- links ---------- */

    // In the desktop app a web link would navigate the app's own window; send it to the browser.
    container.addEventListener('click', (e) => {
        const a = e.target.closest('a[href]');
        if (!a || !Platform.desktop) return;
        const href = a.getAttribute('href');
        if (/^(https?|mailto|tel):/i.test(href)) {
            e.preventDefault();
            Platform.openExternal(href);
        }
    }, true);

    /* ---------- find ---------- */

    function openFind() {
        if (!doc) return;
        $('#findbar').hidden = false;
        const input = $('#find-input');
        const sel = window.getSelection()?.toString().trim();
        if (sel && sel.length < 100 && !sel.includes('\n')) input.value = sel;
        input.focus();
        input.select();
        if (input.value) find('');
    }

    function closeFind() {
        if ($('#findbar').hidden) return;
        $('#findbar').hidden = true;
        $('#find-status').textContent = '';
        eventBus.dispatch('findbarclose', { source: Viewer });
        container.focus({ preventScroll: true });
    }

    function find(type, findPrevious = false) {
        eventBus.dispatch('find', {
            source: Viewer,
            type,
            query: $('#find-input').value,
            caseSensitive: $('#find-case').checked,
            entireWord: $('#find-word').checked,
            highlightAll: true,
            findPrevious,
            matchDiacritics: false,
        });
    }

    const findNext = () => (doc && $('#find-input').value ? find('again', false) : openFind());
    const findPrev = () => (doc && $('#find-input').value ? find('again', true) : openFind());

    function findStatus({ state, matchesCount }) {
        const el = $('#find-status');
        el.classList.toggle('error', state === FindState.NOT_FOUND);
        if (!$('#find-input').value) el.textContent = '';
        else if (state === FindState.NOT_FOUND) el.textContent = 'No matches';
        else if (state === FindState.PENDING) el.textContent = '…';
        else if (matchesCount?.total) el.textContent = `${matchesCount.current} of ${matchesCount.total}${matchesCount.total >= 1000 ? '+' : ''}`;
        if (state === FindState.WRAPPED) UI.toast('Search wrapped around', 1200);
    }
    eventBus.on('updatefindcontrolstate', findStatus);
    eventBus.on('updatefindmatchescount', ({ matchesCount }) => findStatus({ state: FindState.FOUND, matchesCount }));

    /* ---------- annotation editing (draw / add text) ---------- */

    let editKind = null;
    const EDIT = {
        ink: { mode: EditorType.INK, label: '✎ Drawing', color: EditorParam.INK_COLOR, size: EditorParam.INK_THICKNESS, sizeLabel: 'Thickness', min: 1, max: 20, value: 3 },
        text: { mode: EditorType.FREETEXT, label: 'T Click a page to add text', color: EditorParam.FREETEXT_COLOR, size: EditorParam.FREETEXT_SIZE, sizeLabel: 'Size', min: 6, max: 72, value: 14 },
    };

    function setEditMode(kind) {
        if (kind && !doc) return;
        editKind = kind;
        const e = EDIT[kind];
        $('#editbar').hidden = !e;
        app.classList.toggle('editing', !!e);
        const mode = e ? e.mode : EditorType.NONE;
        try {
            // DISABLE means the editor isn't set up yet (it's created once the first page loads).
            const current = pdfViewer.annotationEditorMode;
            if (doc && current !== EditorType.DISABLE && current !== mode) pdfViewer.annotationEditorMode = { mode };
        } catch (err) {
            console.warn(err);
        }
        if (!e) return;
        $('#edit-label').textContent = e.label;
        $('#edit-size-label').textContent = e.sizeLabel;
        const size = $('#edit-size');
        size.min = e.min;
        size.max = e.max;
        size.value = e.value;
        editParam('color');
        editParam('size');
        if (narrow()) UI.toast(kind === 'ink' ? 'Draw with one finger; pinch still zooms' : 'Tap a page to add text');
    }

    function editParam(which) {
        const e = EDIT[editKind];
        if (!e) return;
        const value = which === 'color' ? $('#edit-color').value : +$('#edit-size').value;
        if (which === 'size') e.value = value;
        // Applies to the selected annotation, or else to new ones. (The PDF.js app does
        // this from an event; the viewer component only has the setter.)
        try {
            pdfViewer.annotationEditorParams = { type: e[which], value };
        } catch (err) {
            console.warn(err);
        }
    }

    // The editor manager is private to PDFViewer, but it is the `source` of its
    // state-change events — which is how we reach its undo/redo.
    let editorManager = null;
    eventBus.on('annotationeditorstateschanged', ({ source, details }) => {
        editorManager = source;
        $('#edit-undo').disabled = !details.hasSomethingToUndo;
        $('#edit-redo').disabled = !details.hasSomethingToRedo;
    });
    const resetEditorHistory = () => {
        editorManager = null;
        $('#edit-undo').disabled = $('#edit-redo').disabled = true;
    };
    /* ---------- annotation list ---------- */

    const KINDS = {
        Ink: 'Drawing', FreeText: 'Text', Text: 'Note', Highlight: 'Highlight', Underline: 'Underline',
        StrikeOut: 'Strike-out', Squiggly: 'Squiggly', Square: 'Rectangle', Circle: 'Ellipse', Line: 'Line',
        Polygon: 'Polygon', PolyLine: 'Polyline', Stamp: 'Stamp', Caret: 'Caret', FileAttachment: 'Attachment',
        Sound: 'Sound', Redact: 'Redaction',
    };
    const SKIP = new Set(['Link', 'Widget', 'Popup']); // links and form fields aren't annotations to the user
    let savedCache = null; // { pdf, list } — what's stored in the file, per loaded document

    // Everything the user would call an annotation: unsaved ones made this session,
    // then those stored in the file. Sorted by page.
    async function listAnnotations() {
        if (!doc) return [];
        const pdf = doc.pdf;
        const out = [];
        if (editorManager) {
            for (let i = 0; i < pdf.numPages; i++) {
                for (const ed of editorManager.getEditors(i)) {
                    if (ed.isEmpty()) continue;
                    const isText = ed.div?.classList.contains('freeTextEditor');
                    out.push({
                        key: ed.id, page: i + 1, unsaved: true, editor: ed,
                        kind: isText ? 'Text' : 'Drawing',
                        text: isText ? ed.div.innerText.trim() : '',
                    });
                }
            }
        }
        if (savedCache?.pdf !== pdf) {
            const list = [];
            for (let n = 1; n <= pdf.numPages; n++) {
                const annots = await (await pdf.getPage(n)).getAnnotations();
                for (const a of annots) {
                    if (SKIP.has(a.subtype)) continue;
                    list.push({
                        key: `${n}:${a.id}`, page: n, id: a.id, rect: a.rect,
                        kind: KINDS[a.subtype] || a.subtype,
                        text: (a.contentsObj?.str || a.contents || '').trim(),
                        author: (a.titleObj?.str || a.title || '').trim(),
                    });
                }
            }
            if (doc?.pdf !== pdf) return [];
            savedCache = { pdf, list };
        }
        return [...out, ...savedCache.list].sort((a, b) => a.page - b.page);
    }

    function goToAnnotation(item) {
        if (!doc) return;
        if (item.rect) {
            pdfViewer.scrollPageIntoView({
                pageNumber: item.page,
                destArray: [null, { name: 'XYZ' }, item.rect[0] - 20, item.rect[3] + 40, null],
            });
        } else {
            pdfViewer.scrollPageIntoView({ pageNumber: item.page });
            item.editor?.div?.scrollIntoView({ block: 'center', inline: 'nearest' });
        }
    }

    async function deleteAnnotation(item) {
        if (!doc) return;
        if (item.unsaved) {
            // Through the editor manager so it can be undone with the annotation undo button.
            editorManager.setSelected(item.editor);
            editorManager.delete();
            return;
        }
        const m = /^(\d+)R(\d*)$/.exec(item.id);
        if (!m) return UI.alert('This annotation can\'t be deleted.');
        const num = +m[1];
        const gen = +(m[2] || 0);
        await editPages((lib) => {
            const page = lib.getPage(item.page - 1);
            const annots = page.node.Annots();
            if (!annots) return null;
            const indexOf = (ref) => annots.asArray().findIndex((r) => r instanceof PDFLib.PDFRef && r === ref);
            const target = annots.asArray().find((r) => r instanceof PDFLib.PDFRef && r.objectNumber === num && r.generationNumber === gen);
            if (!target) return null;
            // Take its pop-up note with it.
            const popup = lib.context.lookup(target)?.get(PDFLib.PDFName.of('Popup'));
            for (const ref of [target, popup]) {
                if (!(ref instanceof PDFLib.PDFRef)) continue;
                const i = indexOf(ref);
                if (i >= 0) annots.remove(i);
                lib.context.delete(ref);
            }
            return { page: pdfViewer.currentPageNumber, select: [] };
        }, `Deleted ${item.kind.toLowerCase()}`);
    }

    const undoEdit = () => editorManager?.undo();
    const redoEdit = () => editorManager?.redo();

    eventBus.on('annotationeditormodechanged', ({ mode }) => {
        if (mode === EditorType.NONE && editKind) {
            editKind = null;
            $('#editbar').hidden = true;
            app.classList.remove('editing');
        }
    });

    /* ---------- printing ---------- */

    let printUrls = [];

    function clearPrint() {
        printUrls.forEach(URL.revokeObjectURL);
        printUrls = [];
        $('#print-container').innerHTML = '';
        $('#print-style')?.remove();
    }

    // Render every page to an image and let the platform print the page. This
    // keeps output identical across browsers and the desktop webviews.
    async function print() {
        if (!doc) return;
        const pdf = doc.pdf;
        const total = pdf.numPages;
        if (total > 200 && !(await UI.confirm(`Prepare all ${total} pages for printing? It may take a while.`, 'Print'))) return;
        clearPrint();
        const token = loadToken;
        const out = $('#print-container');
        const storage = pdf.annotationStorage.print;
        try {
            for (let i = 1; i <= total; i++) {
                if (token !== loadToken) return;
                progress(i / total);
                const page = await pdf.getPage(i);
                const base = page.getViewport({ scale: 1 });
                const viewport = page.getViewport({ scale: 150 / 72 });
                const canvas = document.createElement('canvas');
                canvas.width = Math.floor(viewport.width);
                canvas.height = Math.floor(viewport.height);
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = '#fff';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                await page.render({ canvasContext: ctx, viewport, intent: 'print', annotationMode: AnnotationMode.ENABLE_STORAGE, printAnnotationStorage: storage }).promise;
                const url = URL.createObjectURL(await canvasToBlob(canvas, 'image/png'));
                printUrls.push(url);
                const div = document.createElement('div');
                div.className = 'print-page';
                div.style.width = `${base.width}pt`;
                div.style.height = `${base.height}pt`;
                const img = document.createElement('img');
                img.src = url;
                div.appendChild(img);
                out.appendChild(div);
                if (i === 1) {
                    const style = document.createElement('style');
                    style.id = 'print-style';
                    style.textContent = `@page { size: ${base.width}pt ${base.height}pt; margin: 0; }`;
                    document.head.appendChild(style);
                }
            }
            await Promise.all($$('img', out).map((img) => img.decode().catch(() => {})));
        } finally {
            progress(false);
        }
        await Platform.print();
    }
    window.addEventListener('afterprint', () => setTimeout(clearPrint, 1000));

    /* ---------- events from the editor/forms we don't need to surface ---------- */

    eventBus.on('pagesloaded', () => syncPage(pdfViewer.currentPageNumber));
    eventBus.on('rotationchanging', () => Sidebar.rerender());

    /* ---------- public ---------- */

    return {
        eventBus, pdfViewer, linkService,
        open, close, save, saveAs, print, currentFile,
        hasDoc: () => !!doc,
        isDirty,
        deletePages, rotatePages, insertBlank, reorderPages, undoPages,
        canUndo: () => undoStack.length > 0,
        isPresenting: () => !!presenting,
        isEditing: () => !!editKind,
        zoomIn, zoomOut, setZoomValue, setScale,
        next, prev, first, last, goToPage,
        refreshPage: () => doc && syncPage(pdfViewer.currentPageNumber),
        setScrollMode, setSpreadMode, rotate, toggleNight, present, toggleFullscreen,
        openFind, closeFind, find, findNext, findPrev,
        setEditMode, editParam, undoEdit, redoEdit,
        listAnnotations, goToAnnotation, deleteAnnotation,
        back: () => history.back(),
        forward: () => history.forward(),
        confirmDiscard,
    };
})();

/* ---------- sidebar: page thumbnails and outline ---------- */

const Sidebar = (() => {
    const el = $('#sidebar');
    const thumbs = $('#thumbs');
    const outline = $('#outline');
    const annots = $('#annots');
    const THUMB_W = 140;
    let pdf = null;
    let token = 0;
    let items = [];
    let queue = [];
    let busy = false;
    let current = 0;
    let selected = new Set(); // multi-selection (Ctrl/⌘/Shift-click); empty = the current page
    let anchor = 0;

    const io = new IntersectionObserver((entries) => {
        for (const e of entries) {
            if (!e.isIntersecting) continue;
            const item = items[+e.target.dataset.page - 1];
            if (item && !item.done && !item.queued) {
                item.queued = true;
                queue.push(item);
            }
        }
        pump();
    }, { root: thumbs, rootMargin: '300px 0px' });

    async function pump() {
        if (busy) return;
        busy = true;
        const t = token;
        try {
            while (queue.length && t === token) {
                // Render whichever queued page is closest to where the user is.
                queue.sort((a, b) => Math.abs(a.n - current) - Math.abs(b.n - current));
                const item = queue.shift();
                await renderThumb(item, t).catch(() => { item.queued = false; });
            }
        } finally {
            busy = false;
        }
    }

    async function renderThumb(item, t) {
        const page = await pdf.getPage(item.n);
        if (t !== token) return;
        const rotation = (page.rotate + Viewer.pdfViewer.pagesRotation) % 360;
        const v1 = page.getViewport({ scale: 1, rotation });
        const scale = (THUMB_W * Math.min(devicePixelRatio || 1, 2)) / v1.width;
        const viewport = page.getViewport({ scale, rotation });
        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport }).promise;
        if (t !== token) return;
        item.box.style.aspectRatio = `${v1.width} / ${v1.height}`;
        item.box.replaceChildren(canvas);
        item.done = true;
    }

    // `select` is set when reloading after a page edit: keep the scroll position
    // and select the pages that were just changed.
    async function load(doc, select) {
        const keepScroll = select ? thumbs.scrollTop : 0;
        clear();
        pdf = doc;
        const t = token;
        const first = await pdf.getPage(1);
        if (t !== token) return;
        const v = first.getViewport({ scale: 1, rotation: first.rotate });
        const frag = document.createDocumentFragment();
        for (let n = 1; n <= pdf.numPages; n++) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'thumb';
            b.dataset.page = n;
            b.title = `Page ${n}`;
            b.innerHTML = '<div class="tbox"></div><span></span>';
            const box = b.firstElementChild;
            box.style.aspectRatio = `${v.width} / ${v.height}`;
            b.lastElementChild.textContent = n;
            frag.appendChild(b);
            items.push({ n, el: b, box, done: false, queued: false });
        }
        thumbs.appendChild(frag);
        thumbs.scrollTop = keepScroll;
        items.forEach((it) => io.observe(it.el));
        setSelection(select && select.length > 1 ? select : []);
        setCurrent(Viewer.pdfViewer.currentPageNumber || 1);
        loadOutline(t, !select);
        refreshAnnots();
    }

    /* ---------- annotation list ---------- */

    const TRASH = '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>';
    let annotToken = 0;
    let annotTimer;

    const annotsVisible = () => !el.hidden && !annots.hidden;

    async function refreshAnnots() {
        if (!annotsVisible()) return;
        const t = ++annotToken;
        const list = await Viewer.listAnnotations();
        if (t !== annotToken) return;
        if (!list.length) {
            annots.innerHTML = '<p class="muted small pad">No annotations. Add some with ⋯ → Draw / sign or Add text.</p>';
            return;
        }
        const frag = document.createDocumentFragment();
        const head = document.createElement('p');
        head.className = 'annots-head';
        const unsaved = list.filter((a) => a.unsaved).length;
        head.textContent = `${list.length} annotation${list.length === 1 ? '' : 's'}${unsaved ? ` · ${unsaved} unsaved` : ''}`;
        frag.appendChild(head);
        for (const a of list) {
            const row = document.createElement('div');
            row.className = 'arow';
            row.innerHTML = `<button type="button" class="ago"><span class="akind"></span><span class="atext"></span><span class="ameta"></span></button>
                <button type="button" class="icon-btn adel" title="Delete annotation" aria-label="Delete annotation">${TRASH}</button>`;
            const [go, del] = row.children;
            go.querySelector('.akind').textContent = a.kind;
            go.querySelector('.atext').textContent = a.text;
            go.querySelector('.ameta').textContent = [`p. ${items[a.page - 1]?.el.lastElementChild.textContent ?? a.page}`, a.author, a.unsaved && 'unsaved'].filter(Boolean).join(' · ');
            go.title = a.text || a.kind;
            go.onclick = () => {
                Viewer.goToAnnotation(a);
                if (innerWidth < 800) show(false);
            };
            del.onclick = async () => {
                del.disabled = true;
                await Viewer.deleteAnnotation(a);
                refreshAnnots();
            };
            frag.appendChild(row);
        }
        annots.replaceChildren(frag);
    }

    // Annotation editors come and go as the user draws, types, undoes and deletes;
    // watch the page layers and refresh the list while it's showing.
    new MutationObserver((records) => {
        if (!annotsVisible()) return;
        const relevant = records.some((r) => [...r.addedNodes, ...r.removedNodes].some((n) => n.classList?.contains('inkEditor') || n.classList?.contains('freeTextEditor')));
        if (!relevant) return;
        clearTimeout(annotTimer);
        annotTimer = setTimeout(refreshAnnots, 300);
    }).observe($('#viewer'), { childList: true, subtree: true });

    function rerender() {
        if (!pdf) return;
        token++;
        queue = [];
        busy = false;
        for (const it of items) {
            it.done = it.queued = false;
            it.box.replaceChildren();
            io.unobserve(it.el);
            io.observe(it.el);
        }
    }

    function setLabels(labels) {
        items.forEach((it, i) => {
            it.el.lastElementChild.textContent = labels[i] || it.n;
            it.el.title = `Page ${labels[i] || it.n}`;
        });
    }

    function setCurrent(n) {
        if (current === n && items[n - 1]?.el.classList.contains('current')) return;
        items[current - 1]?.el.classList.remove('current');
        current = n;
        const it = items[n - 1];
        if (!it) return;
        it.el.classList.add('current');
        if (!el.hidden && !drag) it.el.scrollIntoView({ block: 'nearest' });
        updateTools();
    }

    /* ---------- selecting and editing pages ---------- */

    function setSelection(pages) {
        selected = new Set(pages);
        items.forEach((it) => it.el.classList.toggle('selected', selected.has(it.n)));
        updateTools();
    }

    // What the page buttons act on: the selection, or else the current page.
    const targets = () => (selected.size ? [...selected].sort((a, b) => a - b) : current ? [current] : []);

    function updateTools() {
        const t = targets();
        const label = (n) => items[n - 1]?.el.lastElementChild.textContent ?? n;
        $('#page-tools-hint').textContent = selected.size > 1
            ? `${selected.size} pages selected`
            : t.length ? `Page ${label(t[0])} · drag to reorder` : '';
        $('[data-pt=delete]').disabled = !t.length || t.length >= items.length;
        $('[data-pt=undo]').disabled = !Viewer.canUndo();
        $$('#page-tools button:not([data-pt=undo]):not([data-pt=delete])').forEach((b) => (b.disabled = !t.length));
    }

    function pageTool(action) {
        const t = targets();
        if (action === 'undo') return Viewer.undoPages();
        if (!t.length) return;
        if (action === 'delete') return Viewer.deletePages(t);
        if (action === 'rotl') return Viewer.rotatePages(t, -90);
        if (action === 'rotr') return Viewer.rotatePages(t, 90);
        if (action === 'blank') return Viewer.insertBlank(t[t.length - 1]);
    }

    $('#page-tools').addEventListener('click', (e) => {
        const b = e.target.closest('[data-pt]');
        if (b && !b.disabled) pageTool(b.dataset.pt);
    });

    thumbs.addEventListener('keydown', (e) => {
        const mod = e.metaKey || e.ctrlKey;
        if (e.key === 'Delete' || e.key === 'Backspace') {
            e.preventDefault();
            if (!$('[data-pt=delete]').disabled) pageTool('delete');
        } else if (mod && e.key.toLowerCase() === 'a') {
            e.preventDefault();
            setSelection(items.map((it) => it.n));
        } else if (e.key === 'Escape' && selected.size) {
            e.stopPropagation();
            setSelection([]);
        } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !mod) {
            e.preventDefault();
            const n = Math.min(items.length, Math.max(1, current + (e.key === 'ArrowDown' ? 1 : -1)));
            if (e.shiftKey) setSelection(range(anchor || current, n));
            else { setSelection([]); anchor = n; }
            Viewer.pdfViewer.currentPageNumber = n;
            items[n - 1]?.el.focus();
        }
    });

    const range = (a, b) => Array.from({ length: Math.abs(b - a) + 1 }, (_, i) => Math.min(a, b) + i);

    /* Drag to reorder. Pointer/touch events rather than HTML5 drag & drop, which
       doesn't work on phones. Mouse: press and move. Touch: long-press, then move. */

    let drag = null;
    let suppressClick = false;
    const dropLine = document.createElement('div');
    dropLine.className = 'drop-line';

    thumbs.addEventListener('pointerdown', (e) => {
        const b = e.target.closest('.thumb');
        if (!b || e.button !== 0 || drag) return;
        drag = { n: +b.dataset.page, x: e.clientX, y: e.clientY, lastY: e.clientY, touch: e.pointerType !== 'mouse', active: false };
        if (drag.touch) drag.timer = setTimeout(startDrag, 450);
    });

    thumbs.addEventListener('pointermove', (e) => {
        if (!drag || drag.touch) return;
        drag.lastY = e.clientY;
        if (!drag.active) {
            if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
            startDrag();
        }
        e.preventDefault();
        placeDrop();
    });

    thumbs.addEventListener('touchmove', (e) => {
        if (!drag) return;
        const t = e.touches[0];
        if (!drag.active) {
            if (Math.hypot(t.clientX - drag.x, t.clientY - drag.y) > 8) endDrag(false); // it's a scroll
            return;
        }
        e.preventDefault();
        drag.lastY = t.clientY;
        placeDrop();
    }, { passive: false });

    window.addEventListener('pointerup', (e) => drag && !drag.touch && endDrag(drag.active));
    thumbs.addEventListener('touchend', () => drag && endDrag(drag.active));
    thumbs.addEventListener('touchcancel', () => drag && endDrag(false));
    thumbs.addEventListener('pointercancel', () => drag && !drag.active && endDrag(false));
    thumbs.addEventListener('contextmenu', (e) => e.target.closest('.thumb') && e.pointerType !== 'mouse' && e.preventDefault());

    function startDrag() {
        if (!drag || drag.active) return;
        drag.active = true;
        drag.moving = selected.has(drag.n) ? targets() : [drag.n];
        if (!selected.has(drag.n)) setSelection([]);
        drag.moving.forEach((n) => items[n - 1]?.el.classList.add('dragging'));
        thumbs.classList.add('reordering');
        thumbs.appendChild(dropLine);
        navigator.vibrate?.(15);
        placeDrop();
        const scroll = () => {
            if (!drag?.active) return;
            const r = thumbs.getBoundingClientRect();
            const edge = 48;
            const d = drag.lastY < r.top + edge ? -1 : drag.lastY > r.bottom - edge ? 1 : 0;
            if (d) {
                thumbs.scrollTop += d * 12;
                placeDrop();
            }
            drag.raf = requestAnimationFrame(scroll);
        };
        drag.raf = requestAnimationFrame(scroll);
    }

    // Work out which gap the pointer is over and draw the insertion line there.
    function placeDrop() {
        const y = drag.lastY;
        const hit = items.find((it) => {
            const r = it.el.getBoundingClientRect();
            return y < r.top + r.height / 2;
        });
        drag.before = hit ? hit.n : items.length + 1;
        const last = items[items.length - 1].el;
        const top = hit ? hit.el.offsetTop : last.offsetTop + last.offsetHeight;
        dropLine.style.top = `${top - 2}px`;
    }

    function endDrag(commit) {
        const d = drag;
        drag = null;
        clearTimeout(d.timer);
        if (!d.active) return;
        cancelAnimationFrame(d.raf);
        suppressClick = true;
        setTimeout(() => (suppressClick = false), 0);
        dropLine.remove();
        thumbs.classList.remove('reordering');
        items.forEach((it) => it.el.classList.remove('dragging'));
        if (!commit || d.before == null) return;
        const moving = d.moving;
        const rest = items.map((it) => it.n).filter((n) => !moving.includes(n));
        const at = rest.filter((n) => n < d.before).length;
        const order = [...rest.slice(0, at), ...moving, ...rest.slice(at)];
        if (order.every((n, i) => n === i + 1)) return;
        Viewer.reorderPages(order, moving.map((_, i) => at + i + 1));
    }

    async function loadOutline(t, fresh) {
        let tree = null;
        let pageMode = null;
        try {
            [tree, pageMode] = await Promise.all([pdf.getOutline(), pdf.getPageMode().catch(() => null)]);
        } catch (_) { /* treat as no outline */ }
        if (t !== token) return;
        if (!tree?.length) {
            outline.innerHTML = '<p class="muted small pad">This document has no outline.</p>';
        } else {
            outline.replaceChildren(buildTree(tree));
        }
        // Honour the document's "open with bookmarks/thumbnails showing" hint on big
        // screens — only when the file is first opened, not when it reloads after a page edit.
        if (fresh && innerWidth >= 1000 && (pageMode === 'UseOutlines' && tree?.length || pageMode === 'UseThumbs')) {
            show(true, pageMode === 'UseOutlines' ? 'outline' : 'thumbs');
        }
    }

    function buildTree(nodes) {
        const ul = document.createElement('ul');
        for (const node of nodes) {
            const li = document.createElement('li');
            const row = document.createElement('div');
            row.className = 'orow';
            const a = document.createElement('a');
            a.href = '#';
            a.textContent = node.title || '(untitled)';
            if (node.bold) a.style.fontWeight = 'bold';
            if (node.italic) a.style.fontStyle = 'italic';
            a.onclick = (e) => {
                e.preventDefault();
                if (node.dest) Viewer.linkService.goToDestination(node.dest);
                else if (node.action) Viewer.linkService.executeNamedAction(node.action);
                else if (node.url) Platform.openExternal(node.url);
                if (innerWidth < 800) show(false);
            };
            if (node.items?.length) {
                const child = buildTree(node.items);
                const open = node.count > 0;
                child.hidden = !open;
                const tog = document.createElement('button');
                tog.type = 'button';
                tog.className = 'otoggle';
                tog.setAttribute('aria-expanded', open);
                tog.setAttribute('aria-label', 'Expand');
                tog.onclick = () => {
                    child.hidden = !child.hidden;
                    tog.setAttribute('aria-expanded', !child.hidden);
                };
                row.append(tog, a);
                li.append(row, child);
            } else {
                row.append(a);
                li.append(row);
            }
            ul.appendChild(li);
        }
        return ul;
    }

    function clear() {
        token++;
        pdf = null;
        queue = [];
        busy = false;
        items.forEach((it) => io.unobserve(it.el));
        items = [];
        current = 0;
        selected = new Set();
        thumbs.innerHTML = '';
        outline.innerHTML = '';
        annots.innerHTML = '';
    }

    function tab(name) {
        $$('#sidebar [role=tab]').forEach((b) => b.setAttribute('aria-selected', b.dataset.tab === name));
        thumbs.hidden = name !== 'thumbs';
        $('#page-tools-wrap').hidden = name !== 'thumbs';
        outline.hidden = name !== 'outline';
        annots.hidden = name !== 'annots';
        if (name === 'annots') refreshAnnots();
        if (name === 'thumbs') items[current - 1]?.el.scrollIntoView({ block: 'center' });
    }

    function show(on = el.hidden, which) {
        el.hidden = !on;
        $('#app').classList.toggle('sidebar-open', on);
        $('#btn-sidebar').setAttribute('aria-pressed', on);
        if (which) tab(which);
        if (on) items[current - 1]?.el.scrollIntoView({ block: 'center' });
        if (on) refreshAnnots();
    }

    thumbs.addEventListener('click', (e) => {
        const b = e.target.closest('.thumb');
        if (!b || suppressClick) return;
        const n = +b.dataset.page;
        if (e.shiftKey) {
            setSelection(range(anchor || current, n));
        } else if (e.metaKey || e.ctrlKey) {
            const next = new Set(selected.size ? selected : [current]);
            next.has(n) ? next.delete(n) : next.add(n);
            setSelection([...next]);
            anchor = n;
        } else {
            setSelection([]);
            anchor = n;
            Viewer.pdfViewer.currentPageNumber = n;
        }
    });

    // On small screens the sidebar covers the page; tapping the page closes it.
    $('#stage').addEventListener('pointerdown', () => {
        if (!el.hidden && innerWidth < 800) show(false);
    }, true);
    $$('#sidebar [role=tab]').forEach((b) => (b.onclick = () => tab(b.dataset.tab)));

    return { load, clear, rerender, setLabels, setCurrent, show, refreshAnnots, isOpen: () => !el.hidden };
})();

/* ---------- recently opened files (desktop: we can reopen by path) ---------- */

const Recent = (() => {
    const KEY = 'pdftools.recent';
    const read = () => { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch (_) { return []; } };
    const write = (list) => { try { localStorage.setItem(KEY, JSON.stringify(list)); } catch (_) { /* ignore */ } render(); };

    function add(path, name) {
        write([{ path, name }, ...read().filter((r) => r.path !== path)].slice(0, 12));
    }

    function remove(path) {
        write(read().filter((r) => r.path !== path));
    }

    function render() {
        const list = Platform.desktop ? read() : [];
        $('#recent-wrap').hidden = !list.length;
        const ul = $('#recent');
        ul.innerHTML = '';
        for (const r of list) {
            const li = document.createElement('li');
            li.innerHTML = '<button type="button" class="name link"></button><span class="size path"></span><button type="button" title="Remove from list" aria-label="Remove from list">✕</button>';
            const [open, , del] = li.children;
            open.textContent = r.name;
            li.children[1].textContent = r.path.slice(0, -r.name.length);
            li.children[1].title = r.path;
            open.onclick = async () => {
                try {
                    await Viewer.open(await Platform.readPath(r.path));
                } catch (e) {
                    remove(r.path);
                    UI.alert(`Couldn't open ${r.name}: ${e.message || e}`);
                }
            };
            del.onclick = () => remove(r.path);
            ul.appendChild(li);
        }
    }

    return { add, render };
})();
