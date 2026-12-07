/* Small UI helpers shared by the viewer and the tools. In-page dialogs replace
   prompt()/confirm(), which some desktop webviews don't implement. */
'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const UI = (() => {
    let queue = Promise.resolve();

    // One dialog at a time; later calls wait their turn.
    function ask({ message, input = false, ok = 'OK', cancel = 'Cancel' }) {
        const run = () => new Promise((resolve) => {
            const dlg = $('#dlg');
            const field = $('#dlg-input');
            $('#dlg-msg').textContent = message;
            $('#dlg-ok').textContent = ok;
            $('#dlg-cancel').textContent = cancel;
            $('#dlg-cancel').hidden = cancel === null;
            field.hidden = !input;
            field.value = '';
            dlg.onclose = () => {
                const yes = dlg.returnValue === 'ok';
                resolve(input ? (yes ? field.value : null) : yes);
            };
            dlg.returnValue = '';
            dlg.showModal();
            (input ? field : $('#dlg-ok')).focus();
        });
        const p = queue.then(run);
        queue = p.catch(() => {});
        return p;
    }

    let toastTimer;
    function toast(msg, ms = 3000) {
        const el = $('#toast');
        el.textContent = msg;
        el.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => (el.hidden = true), ms);
    }

    return {
        password: (message) => ask({ message, input: true, ok: 'Open' }),
        confirm: (message, ok = 'OK', cancel = 'Cancel') => ask({ message, ok, cancel }),
        alert: (message) => ask({ message, cancel: null }),
        toast,
    };
})();
