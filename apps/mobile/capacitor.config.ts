import { KeyboardResize } from '@capacitor/keyboard';

import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
    appId: 'app.clowdy.mobile',
    appName: 'Clowdy',
    webDir: 'dist',
    plugins: {
        CapacitorHttp: { enabled: false },
        SystemBars: { insetsHandling: 'css' },
        Keyboard: { resize: KeyboardResize.None, resizeOnFullScreen: false },
        SplashScreen: { launchAutoHide: false, backgroundColor: '#242526' },
    },
    ios: { contentInset: 'never', allowsLinkPreview: false, scrollEnabled: false },
    android: { backgroundColor: '#242526' },
};

export default config;
