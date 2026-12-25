/**
 * Automatically attaches the per-session CSRF token to all same-origin
 * ComputeFabric Notebook API requests so browser fetch() calls stay protected
 * against cross-site request forgery.
 */
(function () {
    'use strict';

    function getCsrfToken() {
        const meta = document.querySelector('meta[name="cf-csrf-token"]');
        return meta ? (meta.getAttribute('content') || '') : '';
    }

    const origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
        const csrf = getCsrfToken();
        if (!csrf) return origFetch(input, init);

        let urlStr = '';
        if (typeof input === 'string') {
            urlStr = input;
        } else if (input instanceof Request) {
            urlStr = input.url;
        }

        let isSameOriginApi = false;
        try {
            const parsed = new URL(urlStr, window.location.origin);
            isSameOriginApi = parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/');
        } catch {
            isSameOriginApi = urlStr.startsWith('/api/');
        }

        if (!isSameOriginApi) {
            return origFetch(input, init);
        }

        const nextInit = init ? { ...init } : {};
        const headers = new Headers(
            nextInit.headers || (input instanceof Request ? input.headers : undefined)
        );
        if (!headers.has('X-CF-CSRF')) {
            headers.set('X-CF-CSRF', csrf);
        }
        nextInit.headers = headers;
        if (!nextInit.credentials) {
            nextInit.credentials = 'same-origin';
        }
        return origFetch(input, nextInit);
    };
})();
