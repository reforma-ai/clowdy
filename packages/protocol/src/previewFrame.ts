/**
 * The page an agent's HTML mockup runs in (the `preview` of a question's option, opened large). A frame made from text (`srcdoc`, `blob:`) has the content policy of the window
 * around it, which allows no inline script, so whoever serves the app serves this page too, with a policy of its own.
 *
 * The page is cut off from the app: `sandbox` without `allow-same-origin` gives it an origin of its own, so it reads neither the window nor its storage, and the policy blocks
 * every request. The one way out that no policy closes is WebRTC, which can tell a server the address of the person who ran the mockup: the page takes it away before the mockup
 * starts, which stops a careless script, not a determined one (a blank frame inside has its own). The app frames it with the same `sandbox`, sends it the mockup as a message, and hears back only its height and the keys the dialog needs.
 */
export const PREVIEW_FRAME_PATH = '/preview-frame';

export const OPENDIL_RUNTIME_DIRECTORY = 'opendil';
export const OPENDIL_FRAME_PATH = `/${OPENDIL_RUNTIME_DIRECTORY}/frame.html`;
export const OPENDIL_SCRIPT_PATH = `/${OPENDIL_RUNTIME_DIRECTORY}/frame.js`;
// OpenDIL supplies its own CSP in the document. The response adds the sandbox even for direct navigation.
export const OPENDIL_FRAME_POLICY = "sandbox allow-scripts; frame-ancestors 'self'";

export const PREVIEW_FRAME_SANDBOX = 'allow-scripts allow-forms';

export const PREVIEW_FRAME_POLICY = [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'font-src data:',
    'media-src data: blob:',
    "base-uri 'none'",
    // A form's own handler runs; nothing is sent.
    "form-action 'none'",
    "frame-ancestors 'self'",
    `sandbox ${PREVIEW_FRAME_SANDBOX}`,
].join('; ');

/** Takes the mockup's page from the window around it, once, and becomes it. The policy stays: it belongs to the response. */
export const PREVIEW_FRAME_PAGE = `<!doctype html><meta charset="utf-8"><title>Preview</title><script>
delete window.RTCPeerConnection;
delete window.webkitRTCPeerConnection;
addEventListener('message', event => {
    if (event.source !== parent || typeof event.data !== 'string') return;
    document.open();
    document.write(event.data);
    document.close();
});
</script>`;
