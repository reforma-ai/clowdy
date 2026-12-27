// Bundle the views and permission handlers together so their controlled-page registry is shared in the fixture.
export { BrowserViews } from '../src/main/browser/browser';
export { installBrowserPermissions } from '../src/main/browser/browserPermissions';
export { disableSpeculativeDns } from '../src/main/security';
