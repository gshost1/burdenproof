/**
 * Static HTML shell for the live board. Contains no Board data and no inline script or style
 * (CSP: script-src 'self'; style-src 'self'); everything is rendered client-side from /api/state.
 */
export const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>burdenproof · live board</title>
<link rel="stylesheet" href="/assets/app.css">
<script type="module" src="/assets/app.js"></script>
</head>
<body>
<main id="app"><p class="boot">Connecting to the Board…</p></main>
<noscript><p class="boot">The live board needs JavaScript (same-origin only).</p></noscript>
</body>
</html>
`;
