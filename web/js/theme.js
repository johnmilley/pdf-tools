/* Applies the saved theme before first paint (loaded in <head>, after the CSS). */
'use strict';

const Theme = (() => {
    const KEY = 'pdftools.theme';
    const THEMES = [
        ['system', 'System (light/dark)'],
        ['light', 'Light'],
        ['dark', 'Dark'],
        ['ember', 'Ember (original)'],
        ['solarized-light', 'Solarized Light'],
        ['solarized-dark', 'Solarized Dark'],
        ['nord', 'Nord'],
        ['dracula', 'Dracula'],
        ['gruvbox', 'Gruvbox'],
        ['catppuccin-latte', 'Catppuccin Latte'],
        ['catppuccin-mocha', 'Catppuccin Mocha'],
        ['tokyo-night', 'Tokyo Night'],
    ];
    const darkQuery = matchMedia('(prefers-color-scheme: dark)');
    let choice = 'system';
    try { choice = localStorage.getItem(KEY) || 'system'; } catch (_) { /* storage blocked */ }
    if (!THEMES.some(([id]) => id === choice)) choice = 'system';

    function apply() {
        const root = document.documentElement;
        root.dataset.theme = choice === 'system' ? (darkQuery.matches ? 'dark' : 'light') : choice;
        // Browser/OS chrome (mobile address bar, PWA title bar) follows the theme.
        const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
        document.querySelectorAll('meta[name=theme-color]').forEach((m) => {
            m.removeAttribute('media');
            m.content = bg;
        });
    }

    darkQuery.addEventListener('change', () => choice === 'system' && apply());
    apply();

    return {
        THEMES,
        get: () => choice,
        set(id) {
            choice = id;
            try { localStorage.setItem(KEY, id); } catch (_) { /* ignore */ }
            apply();
        },
    };
})();
